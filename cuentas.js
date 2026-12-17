// TENAX Indoor · cuentas de usuario y datos sincronizados entre aparatos (PC, iPad, móvil). Plan gratuito de Cloudflare.
// - Se entra con Google (Google Identity Services): el puente comprueba la firma del aviso de Google y no guarda contraseñas.
// - O con usuario y contraseña propios. La contraseña nunca viaja tal cual: el navegador la convierte con PBKDF2
//   (300.000 vueltas) y el puente guarda solo un resumen con sal. Al crear la cuenta se da un código de recuperación.
// - Otro aparato también puede entrar con un código de 8 letras que se pide desde uno que ya tenga la sesión abierta.
// - Cada usuario tiene su propio «cajón» (un Durable Object con SQLite: UserVault). Nadie más puede leerlo.
// - Los datos que se guardan son los de la app: entrenos (resúmenes y archivos FIT), rutas propias, datos personales,
//   ajustes, tienda y logros. Los tokens de Strava NO se suben: se quedan en cada navegador.
// - «Borrar cuenta» vacía el cajón entero (datos y sesiones) al momento.
// Variable del Worker (Configuración › Variables y secretos, tipo Texto):
//   GOOGLE_CLIENT_ID   el ID de cliente web de Google (termina en .apps.googleusercontent.com). No es secreto.

const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const MAX_ITEM = 1900 * 1024;          // SQLite de Durable Objects admite hasta 2 MB por valor
const QUOTA = 200 * 1024 * 1024;       // 200 MB por usuario (el plan gratis tiene 5 GB en total)
const PULL_BYTES = 6 * 1024 * 1024;    // cada descarga trae como mucho ~6 MB; si hay más, la app pide otra vez
const PAIR_TTL = 10 * 60 * 1000;
const PAIR_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
let jwks = null; // { keys, exp }

const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const randId = (n = 24) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Comprueba el aviso (ID token) que da Google al pulsar «Acceder con Google»
async function verifyGoogle(cred, clientId) {
  const [h, p, sig] = String(cred || '').split('.');
  if (!h || !p || !sig) throw new Error('Aviso de Google no válido');
  const head = JSON.parse(new TextDecoder().decode(b64u(h)));
  const body = JSON.parse(new TextDecoder().decode(b64u(p)));
  if (!jwks || jwks.exp < Date.now() || !jwks.keys.find((k) => k.kid === head.kid)) {
    const r = await fetch(GOOGLE_CERTS);
    const age = +(/max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '')?.[1] || 3600);
    jwks = { keys: (await r.json()).keys || [], exp: Date.now() + age * 1000 };
  }
  const jwk = jwks.keys.find((k) => k.kid === head.kid);
  if (!jwk || head.alg !== 'RS256') throw new Error('Firma de Google desconocida');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p));
  if (!ok) throw new Error('Firma de Google incorrecta');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(body.iss)) throw new Error('El aviso no viene de Google');
  if (body.aud !== clientId) throw new Error('El aviso es para otra app');
  if (!(body.exp * 1000 > Date.now() - 60000)) throw new Error('El aviso de Google ha caducado: vuelve a pulsar el botón');
  if (!body.sub) throw new Error('Google no ha dado el usuario');
  return { sub: String(body.sub), email: body.email_verified ? String(body.email || '') : '', name: String(body.name || body.given_name || '').slice(0, 60), pic: String(body.picture || '').slice(0, 300) };
}

const vault = (env, uid) => env.VAULT.get(env.VAULT.idFromName('u:' + uid));
const call = (stub, path, obj) => stub.fetch('https://vault' + path, { method: 'POST', body: JSON.stringify(obj || {}), headers: { 'Content-Type': 'application/json' } });

// Rutas /acct/* del puente. `reply(body, status)` es el ayudante con CORS del Worker.
export async function handleAccount(req, env, path, reply) {
  if (!env.VAULT || !env.PAIR) return reply({ error: 'Las cuentas no están activadas en el puente' }, 501);
  const clientId = env.GOOGLE_CLIENT_ID || '';
  const pass = async (r) => reply(await r.text(), r.status);
  const json = async () => { try { return await req.json(); } catch { return {}; } };

  if (path === '/acct/config') return reply({ ok: true, google: clientId || null });

  // Entrar con Google
  if (path === '/acct/google' && req.method === 'POST') {
    if (!clientId) return reply({ error: 'Falta GOOGLE_CLIENT_ID en el puente' }, 501);
    const { credential, device } = await json();
    let g;
    try { g = await verifyGoogle(credential, clientId); } catch (e) { return reply({ error: e.message }, 401); }
    const uid = 'g' + g.sub;
    return pass(await call(vault(env, uid), '/login', { uid, email: g.email, name: g.name, pic: g.pic, device, via: 'google' }));
  }

  // Usuario y contraseña. `key` = PBKDF2(contraseña) hecho en el navegador (ver js/account.js).
  if ((path === '/acct/register' || path === '/acct/login' || path === '/acct/recover') && req.method === 'POST') {
    const q = await json();
    const name = String(q.user || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,30}$/.test(name)) return reply({ error: 'El usuario debe tener de 3 a 30 letras sin acentos, números, punto, guion o guion bajo' }, 400);
    if (!/^[0-9a-f]{64}$/.test(String(q.key || ''))) return reply({ error: 'Contraseña no válida' }, 400);
    const uid = 'u' + (await sha256('tenax-user:' + name)).slice(0, 40);
    return pass(await call(vault(env, uid), '/pw-' + path.slice(6), { uid, user: name, key: q.key, code: q.code, device: q.device }));
  }

  // Entrar con un código pedido desde otro aparato
  if (path === '/acct/redeem' && req.method === 'POST') {
    const { code, device } = await json();
    const ip = req.headers.get('CF-Connecting-IP') || '';
    const r = await call(env.PAIR.get(env.PAIR.idFromName('pair')), '/redeem', { code, ip });
    if (!r.ok) return pass(r);
    const { uid } = await r.json();
    return pass(await call(vault(env, uid), '/login', { uid, device, via: 'code' }));
  }

  // A partir de aquí hace falta la sesión: «Authorization: Bearer <uid>.<secreto>»
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const uid = tok.split('.')[0];
  if (!/^[gu][\w-]{3,60}$/.test(uid) || tok.length < uid.length + 20) return reply({ error: 'Inicia sesión otra vez' }, 401);
  const stub = vault(env, uid);
  const body = req.method === 'POST' ? await req.text() : '{}';
  const r = await stub.fetch('https://vault' + path.replace('/acct', ''), {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Token': tok, 'X-Query': new URL(req.url).search },
  });
  if (path === '/acct/pair' && r.ok) { // el cajón confirma la sesión; la sala de códigos guarda el código 10 minutos
    const p = await call(env.PAIR.get(env.PAIR.idFromName('pair')), '/new', { uid });
    return pass(p);
  }
  return pass(r);
}

// ---------- El cajón de cada usuario ----------
export class UserVault {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    this.sql = ctx.storage.sql;
    this.init();
  }
  init() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS item (k TEXT PRIMARY KEY, v TEXT, t INTEGER, m INTEGER, del INTEGER DEFAULT 0, size INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS item_m ON item(m);
      CREATE TABLE IF NOT EXISTS sess (h TEXT PRIMARY KEY, device TEXT, created INTEGER, seen INTEGER);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);`);
  }
  meta(k, v) {
    if (v === undefined) return this.sql.exec('SELECT v FROM meta WHERE k=?', k).toArray()[0]?.v ?? null;
    this.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, v == null ? null : String(v));
  }
  // Hora del servidor siempre creciente: sirve de marca para «dame lo cambiado desde…»
  tick() { const m = Math.max(Date.now(), (+this.meta('m') || 0) + 1); this.meta('m', m); return m; }
  used() { return this.sql.exec('SELECT COALESCE(SUM(size),0) AS s, COUNT(*) AS n FROM item WHERE del=0').toArray()[0]; }
  profile() {
    const u = this.used();
    return { uid: this.meta('uid'), user: this.meta('user') || '', hasPw: !!this.meta('pw'), email: this.meta('email') || '', name: this.meta('name') || '', pic: this.meta('pic') || '',
      created: +this.meta('created') || 0, bytes: u.s, items: u.n, quota: QUOTA, devices: this.sql.exec('SELECT COUNT(*) AS n FROM sess').toArray()[0].n };
  }

  async newSession(device) {
    const secret = randId(24), now = Date.now();
    this.sql.exec('INSERT INTO sess (h, device, created, seen) VALUES (?, ?, ?, ?)', await sha256(secret), String(device || '').slice(0, 60), now, now);
    // Se guardan como mucho 20 aparatos; los que llevan más tiempo sin usarse se cierran
    this.sql.exec('DELETE FROM sess WHERE h NOT IN (SELECT h FROM sess ORDER BY seen DESC LIMIT 20)');
    return { token: this.meta('uid') + '.' + secret, ...this.profile(), now: +this.meta('m') || 0 };
  }
  async setPw(key) { const salt = randId(16); this.meta('salt', salt); this.meta('pw', await sha256(salt + ':' + key)); }
  async checkPw(key) { return !!this.meta('pw') && (await sha256(this.meta('salt') + ':' + key)) === this.meta('pw'); }
  async newRecovery() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    const code = [...b].map((x) => PAIR_ABC[x % PAIR_ABC.length]).join('');
    this.meta('rec', await sha256('rec:' + code));
    return code.match(/.{4}/g).join('-');
  }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    const ok = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json' } });
    let q = {};
    try { q = await req.json(); } catch { /* vacío */ }

    if (path === '/login') { // solo lo llama el propio Worker después de comprobar Google o el código
      if (!this.meta('uid')) { this.meta('uid', q.uid); this.meta('created', Date.now()); }
      if (q.email) this.meta('email', q.email);
      if (q.name) this.meta('name', q.name);
      if (q.pic) this.meta('pic', q.pic);
      return ok(await this.newSession(q.device));
    }

    if (path.startsWith('/pw-')) { // usuario y contraseña (solo lo llama el Worker)
      const kind = path.slice(4);
      const exists = !!this.meta('uid');
      if (kind === 'register') {
        if (exists) return ok({ error: 'Ese usuario ya existe. Elige otro o entra con él.' }, 409);
        this.meta('uid', q.uid); this.meta('created', Date.now()); this.meta('name', q.user); this.meta('user', q.user);
        await this.setPw(q.key);
        const rec = await this.newRecovery();
        return ok({ ...(await this.newSession(q.device)), recovery: rec, created: true });
      }
      if (!exists || !this.meta('pw')) return ok({ error: 'Usuario o contraseña incorrectos' }, 401);
      const fails = JSON.parse(this.meta('fails') || '{"n":0,"t":0}');
      if (fails.n >= 10 && Date.now() - fails.t < 15 * 60 * 1000) return ok({ error: 'Demasiados intentos. Espera 15 minutos.' }, 429);
      const bad = () => { this.meta('fails', JSON.stringify({ n: (Date.now() - fails.t < 15 * 60 * 1000 ? fails.n : 0) + 1, t: Date.now() })); };
      if (kind === 'login') {
        if (!(await this.checkPw(q.key))) { bad(); return ok({ error: 'Usuario o contraseña incorrectos' }, 401); }
        this.meta('fails', null);
        return ok(await this.newSession(q.device));
      }
      if (kind === 'recover') { // código de recuperación + contraseña nueva; se cierran los demás aparatos
        const code = String(q.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!code || (await sha256('rec:' + code)) !== this.meta('rec')) { bad(); return ok({ error: 'Código de recuperación incorrecto' }, 401); }
        this.meta('fails', null);
        this.sql.exec('DELETE FROM sess');
        await this.setPw(q.key);
        const rec = await this.newRecovery();
        return ok({ ...(await this.newSession(q.device)), recovery: rec });
      }
    }

    // Resto: sesión obligatoria
    const tok = req.headers.get('X-Token') || '';
    const h = await sha256(tok.slice(tok.indexOf('.') + 1));
    const s = this.sql.exec('SELECT seen FROM sess WHERE h=?', h).toArray()[0];
    if (!s || tok.split('.')[0] !== this.meta('uid')) return ok({ error: 'La sesión ya no es válida: vuelve a entrar' }, 401);
    if (Date.now() - s.seen > 3600e3) this.sql.exec('UPDATE sess SET seen=? WHERE h=?', Date.now(), h);

    if (path === '/me' || path === '/pair') return ok({ ok: true, ...this.profile() });

    // Lo que ha cambiado desde «since» (hora del servidor). Los valores muy grandes van aparte (/item).
    if (path === '/pull') {
      const since = +q.since || 0;
      const rows = this.sql.exec('SELECT k, t, m, del, size FROM item WHERE m > ? ORDER BY m LIMIT 5000', since).toArray();
      const items = []; let bytes = 0, upto = since, more = rows.length === 5000;
      for (const r of rows) {
        if (bytes > PULL_BYTES) { more = true; break; }
        const it = { k: r.k, t: r.t, m: r.m };
        if (r.del) it.del = 1;
        else if (r.size > 256 * 1024) it.big = r.size;
        else { it.v = this.sql.exec('SELECT v FROM item WHERE k=?', r.k).toArray()[0].v; bytes += r.size; }
        items.push(it); upto = r.m;
      }
      return ok({ items, upto, more, now: +this.meta('m') || 0 });
    }
    if (path === '/item') {
      const k = new URLSearchParams(req.headers.get('X-Query') || '').get('k') || q.k;
      const r = this.sql.exec('SELECT v, t, m, del FROM item WHERE k=?', k).toArray()[0];
      return r ? ok({ k, v: r.del ? null : r.v, t: r.t, m: r.m, del: r.del ? 1 : 0 }) : ok({ error: 'No existe' }, 404);
    }

    // Subir cambios: [{k, v, t, del}]. Gana el cambio más reciente (t = hora del aparato que lo hizo).
    if (path === '/push') {
      const list = Array.isArray(q.items) ? q.items.slice(0, 2000) : [];
      let used = this.used().s; const res = []; let refused = 0;
      for (const it of list) {
        const k = String(it.k || '').slice(0, 200);
        if (!/^[\w.:-]+$/.test(k)) continue;
        const t = Math.min(+it.t || Date.now(), Date.now() + 60000);
        const cur = this.sql.exec('SELECT t, size FROM item WHERE k=?', k).toArray()[0];
        if (cur && cur.t > t) { res.push({ k, skip: 1 }); continue; } // en el servidor hay algo más nuevo
        const v = it.del ? null : (typeof it.v === 'string' ? it.v : JSON.stringify(it.v ?? null));
        const size = v ? v.length : 0;
        if (size > MAX_ITEM || used - (cur?.size || 0) + size > QUOTA) { refused++; continue; }
        used += size - (cur?.size || 0);
        const m = this.tick();
        this.sql.exec('INSERT OR REPLACE INTO item (k, v, t, m, del, size) VALUES (?, ?, ?, ?, ?, ?)', k, v, t, m, it.del ? 1 : 0, size);
        res.push({ k, m });
      }
      // Las marcas de borrado de más de 180 días ya no hacen falta
      this.sql.exec('DELETE FROM item WHERE del=1 AND t < ?', Date.now() - 180 * 864e5);
      return ok({ ok: true, res, refused, now: +this.meta('m') || 0, bytes: used, quota: QUOTA });
    }

    if (path === '/password') { // cambiar la contraseña desde un aparato con la sesión abierta
      if (!this.meta('user')) return ok({ error: 'Esta cuenta entra con Google: no tiene contraseña' }, 400);
      if (!/^[0-9a-f]{64}$/.test(String(q.key || ''))) return ok({ error: 'Contraseña no válida' }, 400);
      await this.setPw(q.key);
      this.sql.exec('DELETE FROM sess WHERE h<>?', h); // se cierran los demás aparatos
      return ok({ ok: true, recovery: await this.newRecovery() });
    }
    if (path === '/logout') { this.sql.exec('DELETE FROM sess WHERE h=?', h); return ok({ ok: true }); }
    if (path === '/logout-all') { this.sql.exec('DELETE FROM sess'); return ok({ ok: true }); }
    if (path === '/delete') { // borra TODO: datos, aparatos y perfil
      this.sql.exec('DELETE FROM item; DELETE FROM sess; DELETE FROM meta;');
      await this.ctx.storage.deleteAll();
      this.init();
      return ok({ ok: true, deleted: true });
    }
    return ok({ error: 'Ruta desconocida' }, 404);
  }
}

// ---------- Sala de códigos para entrar desde otro aparato ----------
export class PairRoom {
  constructor(ctx) { this.ctx = ctx; this.fails = new Map(); }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const ok = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json' } });
    const q = await req.json().catch(() => ({}));
    const st = this.ctx.storage, now = Date.now();
    if (path === '/new') {
      const prev = await st.get('u:' + q.uid); // un código vivo por usuario
      if (prev) await st.delete('c:' + prev);
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      const code = [...bytes].map((b) => PAIR_ABC[b % PAIR_ABC.length]).join('');
      await st.put({ ['c:' + code]: { uid: q.uid, exp: now + PAIR_TTL }, ['u:' + q.uid]: code });
      if (!(await st.getAlarm())) await st.setAlarm(now + PAIR_TTL + 1000);
      return ok({ ok: true, code, exp: now + PAIR_TTL });
    }
    if (path === '/redeem') {
      const ip = String(q.ip || '');
      const f = this.fails.get(ip);
      if (f && f.n >= 10 && now - f.t < 15 * 60 * 1000) return ok({ error: 'Demasiados intentos: espera 15 minutos' }, 429);
      const code = String(q.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const v = code.length === 8 ? await st.get('c:' + code) : null;
      if (!v || v.exp < now) {
        this.fails.set(ip, { n: (f && now - f.t < 15 * 60 * 1000 ? f.n : 0) + 1, t: now });
        return ok({ error: 'Código no válido o caducado. Pide uno nuevo en el otro aparato.' }, 404);
      }
      await st.delete(['c:' + code, 'u:' + v.uid]);
      return ok({ ok: true, uid: v.uid });
    }
    return ok({ error: 'Ruta desconocida' }, 404);
  }
  // Limpieza de códigos caducados
  async alarm() {
    const st = this.ctx.storage, now = Date.now();
    const all = await st.list({ prefix: 'c:' });
    let next = 0;
    for (const [k, v] of all) {
      if (v.exp < now) await st.delete([k, 'u:' + v.uid]);
      else next = Math.max(next, v.exp);
    }
    if (next) await st.setAlarm(next + 1000);
  }
}
