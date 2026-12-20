// TENAX Indoor · puente de la app con Strava (y, opcional, con tu Garmin personal). Cloudflare Worker, plan gratuito.
// Es UN solo puente para todos los usuarios de TENAX: lo monta el dueño de la app una vez y cada usuario
// solo pulsa «Conectar con Strava» e inicia sesión con su cuenta. Los tokens de cada usuario se quedan en su navegador.
//  - Strava: cambiar el código de acceso por el token necesita el «client secret», que no puede ir en la web.
//  - Garmin (opcional, solo para el dueño): su API personal no deja llamarla desde una web y la clave es privada.
// Secretos del Worker en Cloudflare (nunca en el código ni en GitHub):
//   STRAVA_CLIENT_ID      número de la app TENAX en Strava (strava.com/settings/api)
//   STRAVA_CLIENT_SECRET  secreto de esa app
//   ALLOWED_ORIGIN        https://blackbirdgamer.github.io   (opcional; es el valor por defecto)
//   GARMIN_API_KEY        opcional: tu clave personal de Garmin Connect (solo lee TU cuenta)
//   APP_KEY               opcional: contraseña para usar las rutas de Garmin personal desde tu TENAX
// Cuentas (cuentas.js): Durable Objects VAULT (UserVault) y PAIR (PairRoom); variable GOOGLE_CLIENT_ID (va en wrangler.toml, no es secreta).
// Catastro (catastro.js): edificios compartidos, en R2 (vinculación CATASTRO, bucket tenax-catastro). Opcional.
// TENAX Live (directos para espectadores): Durable Object LIVE (clase LiveLobby, ver wrangler.toml). No necesita secretos.
//   Solo viajan datos ligeros (distancia, vatios, pulso, cadencia, velocidad y la ruta), nunca vídeo:
//   la web «directo/» reconstruye la vista con ellos. Todo cabe en el plan gratuito de Cloudflare.

import { handleAccount, UserVault, PairRoom } from './cuentas.js';
import { handleCatastro } from './catastro.js';
import { OnlineHub } from './online.js';
import { ChatBook, cleanName } from './chat.js';
import { Avisos } from './avisos.js';
export { UserVault, PairRoom };

const GARMIN = 'https://personal.connectapi.garmin.com';
const STRAVA = 'https://www.strava.com';
let roomsCache = null;  // { at, body } de /online/rooms
let garminToken = null; // { token, exp } en memoria del Worker (dura 24 h)

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const allowed = [env.ALLOWED_ORIGIN || 'https://blackbirdgamer.github.io', 'http://127.0.0.1:8642', 'http://localhost:8642'];
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Headers': 'Content-Type, X-Tenax-Key, X-Strava-Token, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const reply = (body, status = 200, type = 'application/json') =>
      new Response(typeof body === 'string' || body instanceof ArrayBuffer ? body : JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': type } });

    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    // GPS y relojes (Garmin, Traccar, OsmAnd, GPSLogger…) mandan su posición aquí. No son una web, así que no
    // traen Origin: se comprueba la clave del canal, que solo conoce su dueño (va dentro del enlace).
    if (path.startsWith('/live/push/') || path.startsWith('/live/g/') || (path.startsWith('/live/race/') && req.method === 'GET') || path.startsWith('/live/chat/') || path.startsWith('/live/notify/')) { // /live/g/<código>: el código corto del campo Garmin
      if (!env.LIVE) return reply({ error: 'El directo no está activado en el puente' }, 501);
      return env.LIVE.get(env.LIVE.idFromName('lobby')).fetch(req);
    }
    // Las rutas públicas (Strava) solo se atienden desde la propia app; las de Garmin personal, además, con APP_KEY
    if (!allowed.includes(origin)) return reply({ error: 'Origen no permitido' }, 403);
    // Edificios del Catastro compartidos entre todos (caché en R2, ver catastro.js)
    if (path.startsWith('/catastro/')) {
      try { return await handleCatastro(req, env, ctx, path, cors); } catch (e) { return reply({ error: 'Fallo del puente: ' + e.message }, 500); }
    }
    // Cuentas de usuario y datos sincronizados entre aparatos (ver cuentas.js)
    if (path.startsWith('/acct/')) {
      try { return await handleAccount(req, env, path, reply); } catch (e) { return reply({ error: 'Fallo del puente: ' + e.message }, 500); }
    }
    const owner = !!env.APP_KEY && req.headers.get('X-Tenax-Key') === env.APP_KEY;
    if (path.startsWith('/garmin/') && !owner) return reply({ error: 'Clave de la app incorrecta' }, 401);

    // ---------- TENAX Live: todo pasa por una única «sala» (un Durable Object) ----------
    if (path === '/live/device' && req.method === 'POST') { // la app registra su canal para los dispositivos GPS
      if (!env.LIVE) return reply({ error: 'El directo no está activado en el puente' }, 501);
      const r = await env.LIVE.get(env.LIVE.idFromName('lobby')).fetch(req);
      return reply(await r.text(), r.status);
    }
    if (path === '/live/ws') {
      if (!env.LIVE) return reply({ error: 'El directo no está activado en el puente' }, 501);
      if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return reply({ error: 'Se espera WebSocket' }, 426);
      return env.LIVE.get(env.LIVE.idFromName('lobby')).fetch(req);
    }

    // ---------- Modo online por ruta (ver online.js): va en la misma sala que el directo ----------
    if (path.startsWith('/online/')) {
      if (!env.LIVE) return reply({ error: 'El online no está activado en el puente' }, 501);
      const lobby = env.LIVE.get(env.LIVE.idFromName('lobby'));
      if (path === '/online/ws') {
        if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return reply({ error: 'Se espera WebSocket' }, 426);
        return lobby.fetch(req);
      }
      if (path === '/online/rooms') { // «N online» de cada ruta: lo piden todos al abrir las rutas (y cada 30 s), así que se guarda 15 s
        const now = Date.now();
        if (!roomsCache || now - roomsCache.at > 15000) { const r = await lobby.fetch(req); if (r.status !== 200) return reply(await r.text(), r.status); roomsCache = { at: now, body: await r.text() }; }
        return reply(roomsCache.body);
      }
      const r = await lobby.fetch(req);
      if (r.status === 200) roomsCache = null;
      return reply(await r.text(), r.status);
    }

    try {
      if (path === '/ping') return reply({ ok: true, owner, live: !!env.LIVE, garmin: owner && !!env.GARMIN_API_KEY, strava: !!(env.STRAVA_CLIENT_ID && env.STRAVA_CLIENT_SECRET), stravaClientId: env.STRAVA_CLIENT_ID || null });

      // ---------- Garmin (solo lectura) ----------
      if (path.startsWith('/garmin/')) {
        if (!env.GARMIN_API_KEY) return reply({ error: 'Falta GARMIN_API_KEY en el Worker' }, 400);
        const get = async (p, accept = '*/*') => {
          let r = await fetch(GARMIN + p, { headers: { Authorization: 'Bearer ' + (await garminAccess(env)), Accept: accept } });
          if (r.status === 401) { // token caducado antes de tiempo: se pide otro y se repite
            garminToken = null;
            r = await fetch(GARMIN + p, { headers: { Authorization: 'Bearer ' + (await garminAccess(env)), Accept: accept } });
          }
          return r;
        };
        if (path === '/garmin/activities') {
          const q = new URLSearchParams({ start: url.searchParams.get('start') || '0', limit: String(Math.min(100, Number(url.searchParams.get('limit')) || 50)), sortOrder: 'desc', excludeChildren: 'true' });
          if (url.searchParams.get('startDate')) q.set('startDate', url.searchParams.get('startDate'));
          const r = await get('/activitylist-service/activities/search/activities?' + q);
          return reply(r.status === 204 ? '[]' : await r.text(), r.ok ? 200 : r.status);
        }
        const m = path.match(/^\/garmin\/file\/(\d+)$/);
        if (m) {
          const r = await get('/download-service/files/activity/' + m[1], 'application/zip, application/x-zip-compressed, application/octet-stream');
          return reply(await r.arrayBuffer(), r.ok ? 200 : r.status, 'application/zip');
        }
        if (path === '/garmin/daily') {
          const d = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : new Date().toISOString().slice(0, 10);
          const r = await get('/usersummary-service/usersummary/daily?calendarDate=' + d);
          return reply(r.status === 204 ? '{}' : await r.text(), r.ok ? 200 : r.status);
        }
        if (path === '/garmin/hrzones') {
          const r = await get('/biometric-service/heartRateZones/v2');
          return reply(await r.text(), r.ok ? 200 : r.status);
        }
        return reply({ error: 'Ruta desconocida' }, 404);
      }

      // ---------- Strava ----------
      if (path === '/strava/token' && req.method === 'POST') {
        if (!env.STRAVA_CLIENT_ID || !env.STRAVA_CLIENT_SECRET) return reply({ error: 'Faltan los datos de Strava en el Worker' }, 400);
        const body = await req.json();
        const form = new URLSearchParams({ client_id: env.STRAVA_CLIENT_ID, client_secret: env.STRAVA_CLIENT_SECRET });
        if (body.code) { form.set('code', body.code); form.set('grant_type', 'authorization_code'); }
        else if (body.refresh_token) { form.set('refresh_token', body.refresh_token); form.set('grant_type', 'refresh_token'); }
        else return reply({ error: 'Falta code o refresh_token' }, 400);
        const r = await fetch(STRAVA + '/oauth/token', { method: 'POST', body: form });
        const j = await r.json();
        // Solo lo necesario: tokens, caducidad y nombre del deportista
        return reply({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at, athlete: j.athlete ? { firstname: j.athlete.firstname } : undefined, error: r.ok ? undefined : (j.message || 'Strava rechazó la conexión') }, r.ok ? 200 : r.status);
      }
      if (path === '/strava/revoke' && req.method === 'POST') { // al desconectar, Strava retira el permiso
        const tok = req.headers.get('X-Strava-Token');
        if (!tok) return reply({ error: 'Falta el token de Strava' }, 401);
        const r = await fetch(STRAVA + '/oauth/deauthorize', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
        return reply({ ok: r.ok }, r.ok ? 200 : r.status);
      }
      // Solo lectura de lo del propio deportista: perfil, lista de salidas y la potencia/pulso de cada una (streams)
      const s = path.match(/^\/strava\/api\/(uploads(?:\/\d+)?|athlete|athlete\/activities|activities\/\d+\/streams)$/);
      if (s) {
        const tok = req.headers.get('X-Strava-Token');
        if (!tok) return reply({ error: 'Falta el token de Strava' }, 401);
        const r = await fetch(STRAVA + '/api/v3/' + s[1] + url.search, {
          method: req.method,
          headers: { Authorization: 'Bearer ' + tok, ...(req.method === 'POST' ? { 'Content-Type': req.headers.get('Content-Type') } : {}) },
          body: req.method === 'POST' ? await req.arrayBuffer() : undefined,
        });
        return reply(await r.text(), r.status);
      }
      return reply({ error: 'Ruta desconocida' }, 404);
    } catch (e) {
      return reply({ error: String(e.message || e) }, 502);
    }
  },
};

async function garminAccess(env) {
  if (garminToken && garminToken.exp > Date.now() + 3600 * 1000) return garminToken.token;
  const r = await fetch(GARMIN + '/personalapitoken-service/personal-api/personal-api-key/token', {
    method: 'POST',
    headers: { Authorization: 'ApiKey ' + env.GARMIN_API_KEY },
  });
  const text = (await r.text()).trim();
  if (!r.ok) throw new Error('Garmin rechazó la clave (' + r.status + '). ¿Ha caducado?');
  let token = text;
  try { const j = JSON.parse(text); token = j.access_token || j.accessToken || j.token || text; } catch { /* JWT en texto */ }
  token = token.replace(/^"|"$/g, '');
  let exp = Date.now() + 20 * 3600 * 1000;
  try { // el token es un JWT: su caducidad real va dentro
    const p = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (p.exp) exp = p.exp * 1000;
  } catch { /* se queda la estimación */ }
  garminToken = { token, exp };
  return garminToken.token;
}

// ======================= TENAX Live =======================
function haversine(a1, o1, a2, o2) {
  const r = Math.PI / 180, dA = (a2 - a1) * r, dO = (o2 - o1) * r;
  const h = Math.sin(dA / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(dO / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function bearingDeg(a1, o1, a2, o2) {
  const r = Math.PI / 180;
  return ((Math.atan2((o2 - o1) * r * Math.cos(a1 * r), (a2 - a1) * r) / r) + 360) % 360;
}
// Una sola sala para todos: los ciclistas que emiten (role=rider) y los espectadores (role=viewer).
// Usa la API de WebSockets con hibernación: si nadie emite, la sala se duerme y no gasta.
// Mensajes del ciclista:  {t:'hello', mode:'in'|'out', name, kit, route:{name,total,pts:[[lat,lon,ele,d],...]}, start}
//                         {t:'s', d, p, hr, cad, v, g, el, pause}   (cada segundo)   ·   {t:'bye'}
//   En exterior (mode 'out', GPS del móvil) no hay ruta previa: cada 's' trae además lat, lon, alt y hdg
//   (sin lat/lon dentro de la zona privada) y la sala guarda el recorrido para quien entre tarde ({t:'trail', pts}).
// Mensajes al espectador: {t:'list', riders:[...]} (en la portada) · {t:'hello',...} {t:'s',...} {t:'end'} {t:'off'}
// Al ciclista:            {t:'viewers', n}
const MAX_RIDERS = 60, MAX_VIEWERS = 400, MAX_HELLO = 250000;
// Carrera o evento: el ciclista prepara en la app el evento, su dorsal, la hora de salida y el track.
// Vale de 12 h antes de la salida a 24 h después (sin hora, siempre). En exterior, cada posición se sitúa
// sobre el track (rd = metros recorridos del recorrido; off = fuera del recorrido) para que el espectador
// vea cuánto le queda y lo que tiene por delante.
const RACE_BEFORE = 12 * 3600e3, RACE_AFTER = 24 * 3600e3;
const cleanPts = (a) => (Array.isArray(a) ? a.slice(0, 4000).map((q) => (Array.isArray(q) ? q.slice(0, 4).map((x) => (x == null ? null : Math.round(+x * 1e5) / 1e5)) : [0, 0, 0, 0])) : []);
const cleanRace = (r) => ({ event: String(r?.event || '').slice(0, 60), bib: String(r?.bib || '').slice(0, 8), start: Math.max(0, +r?.start || 0) });
// Clasificación de una carrera en el rodillo (la manda la app cada pocos segundos): { p: puesto, n: participantes,
// rows: [[puesto (0 = sin puesto), nombre, país, segundos de diferencia (+ va por delante de él), es él (0/1)]] } (máx. 8 filas)
const cleanRk = (k) => {
  if (!k || typeof k !== 'object' || !Array.isArray(k.rows)) return undefined;
  const int = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+x) || 0));
  const rows = k.rows.slice(0, 8).filter(Array.isArray).map((r) => [int(r[0], 0, 99999), String(r[1] ?? '').slice(0, 20), /^[A-Za-z]{2}$/.test(r[2]) ? String(r[2]).toUpperCase() : '', int(r[3], -86400, 86400), r[4] ? 1 : 0]);
  return rows.length ? { p: int(k.p, 0, 99999), n: int(k.n, 0, 99999), rows } : undefined;
};
// Bloque del entrenamiento en curso (lo manda la app en cada estado; si no hay entrenamiento, no viene)
const cleanWk = (w) => {
  if (!w || typeof w !== 'object') return undefined;
  const int = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+x) || 0));
  const wp = Array.isArray(w.wp) ? w.wp.slice(0, 200).filter(Array.isArray).map((b) => [int(b[0], 0, 86400), int(b[1], 0, 400), int(b[2], 0, 400), b[3] ? 1 : 0]) : undefined;
  return { ...(wp && wp.length ? { wp } : {}), n: String(w.n ?? '').slice(0, 40), i: int(w.i, 0, 999), c: int(w.c, 0, 999), l: String(w.l ?? '').slice(0, 28), w: int(w.w, 0, 3000), left: int(w.left, 0, 86400), free: w.free ? 1 : 0, k: Math.round(Math.max(0, Math.min(99, +w.k || 0)) * 10) / 10, cad: int(w.cad, 0, 250), ok: w.ok ? 1 : 0, ...(w.nx && typeof w.nx === 'object' ? { nx: { l: String(w.nx.l ?? '').slice(0, 28), w: int(w.nx.w, 0, 3000), dur: int(w.nx.dur, 0, 86400), free: w.nx.free ? 1 : 0 } } : {}) };
};
const raceNow = (r, now = Date.now()) => !!r && (!r.start || (now > r.start - RACE_BEFORE && now < r.start + RACE_AFTER));
// Punto del track más cercano a una posición, buscando primero cerca de donde iba (y hacia delante):
// así en un recorrido de ida y vuelta o que se cruza consigo mismo no salta al otro lado.
function snapRace(rr, lat, lon) {
  const P = rr.pts, n = P.length;
  if (n < 2) return null;
  const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110540;
  const seg = (i) => {
    const a = P[i], b = P[i + 1];
    const ax = (a[1] - lon) * kx, ay = (a[0] - lat) * ky, dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    return { e: Math.hypot(ax + t * dx, ay + t * dy), d: a[3] + t * (b[3] - a[3]), i };
  };
  let best = null;
  if (rr.idx != null) {
    for (let i = Math.max(0, rr.idx - 8); i < Math.min(n - 1, rr.idx + 160); i++) { const s = seg(i); if (!best || s.e < best.e) best = s; }
    if (best && best.e < 60) { rr.idx = best.i; return best; }
  }
  // Perdido (o al empezar): todo el track; entre los tramos cercanos, el primero por delante de donde iba
  const prev = rr.rd || 0;
  let ahead = null; best = null;
  for (let i = 0; i < n - 1; i++) {
    const s = seg(i);
    if (!best || s.e < best.e) best = s;
    if (s.e < 80 && s.d >= prev - 300 && (!ahead || s.d < ahead.d - 500 || (Math.abs(s.d - ahead.d) <= 500 && s.e < ahead.e))) ahead = s;
  }
  const pick = ahead || best;
  if (pick.e < 150) rr.idx = pick.i;
  return pick;
}

// ---- Datos extra para el campo de datos TENAX del reloj (w=1): subida que viene y perfil por delante ----
// Altura del track a una distancia (pts = [[lat,lon,ele,d],...] ordenados por d)
function eleAt(P, d) {
  let lo = 0, hi = P.length - 1;
  if (d <= P[0][3]) return P[0][2];
  if (d >= P[hi][3]) return P[hi][2];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m][3] <= d) lo = m; else hi = m; }
  const a = P[lo], b = P[hi], L = b[3] - a[3];
  if (a[2] == null || b[2] == null) return a[2] ?? b[2];
  return L > 0 ? a[2] + ((d - a[3]) / L) * (b[2] - a[2]) : a[2];
}
// Un dispositivo que manda cada «every» segundos se da por terminado tras 5 min, o 3 envíos perdidos si es más lento
const CHEER_MAX = 9;
const endAfter = (s) => Math.max(5 * 60 * 1000, ((s?.every || 0) * 3 + 60) * 1000);
function aheadInfo(P, rd) {
  if (!(P?.length > 1) || P.every((q) => q[2] == null)) return {};
  const total = P[P.length - 1][3], out = {};
  // Perfil de los próximos 10 km (cada 400 m), en metros enteros
  const pf = [];
  for (let d = rd; d <= Math.min(total, rd + 10000) && pf.length < 26; d += 400) { const e = eleAt(P, d); pf.push(e == null ? 0 : Math.round(e)); }
  if (pf.length > 2) { out.pf = pf; out.pd = 400; }
  // Próxima subida (o la que estás subiendo): tramo que gana ≥ 25 m con media ≥ 3 % en los próximos 30 km
  const step = 100, E = [];
  for (let d = rd; d <= Math.min(total, rd + 30000); d += step) E.push(eleAt(P, d) ?? 0);
  const g5 = (i) => (i + 5 < E.length ? (E[i + 5] - E[i]) / (5 * step) : 0);
  for (let i = 0; i < E.length - 5; i++) {
    if (g5(i) < 0.03) continue;
    let top = i, j = i;
    while (j < E.length - 1) { // sigue mientras no baje 15 m desde lo más alto ni pase 1 km sin ganar altura
      j++;
      if (E[j] > E[top]) top = j;
      if (E[top] - E[j] > 15 || (j - top) * step > 1000) break;
    }
    while (i < top && E[i + 1] - E[i] < step * 0.01) i++; // empieza donde de verdad se empina
    const gain = E[top] - E[i], len = (top - i) * step;
    if (gain >= 25 && len > 0 && gain / len >= 0.03) {
      out.cl = { i: i * step, l: len, g: Math.round((gain / len) * 1000), u: Math.round(gain) };
      break;
    }
    i = Math.max(i, top);
  }
  return out;
}

export class LiveLobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.last = new Map();   // id -> último estado (en memoria; si la sala se durmió, se rehace con el siguiente)
    this.listAt = 0;
    this.trail = new Map();  // id -> recorrido en exterior [[lat,lon,alt,d],...]
    this.devs = new Map();   // id -> salida activa enviada por un GPS o reloj (sin app abierta)
    this.rr = new Map();     // id -> track de la carrera { pts, idx, rd } para situar las posiciones
    this.cheers = new Map(); // id -> { n, nm } ánimos de los espectadores en esta salida
    this.on = new OnlineHub(ctx); // modo online por ruta (online.js)
    this.chat = new ChatBook(ctx); // chat del directo con mensajes guardados (chat.js)
    this.avisos = new Avisos(ctx);  // avisos en el móvil del ciclista (Web Push, avisos.js)
    ctx.blockConcurrencyWhile(async () => { // tras dormirse la sala, se recuperan las salidas de dispositivos
      for (const [k, v] of await ctx.storage.list({ prefix: 'ds:' })) this.devs.set(k.slice(3), v);
      for (const id of this.devs.keys()) { const tr = await ctx.storage.get('tr:' + id); if (tr) { tr.start = this.devs.get(id).start; this.trail.set(id, tr); } }
    });
  }

  // ---------- GPS y relojes ----------
  // La app registra el canal (id + clave + nombre + maillot + zona privada) para que un dispositivo pueda emitir en él.
  async deviceRegister(req) {
    let m; try { m = await req.json(); } catch { return new Response('{"error":"JSON no válido"}', { status: 400 }); }
    const id = String(m.id || ''), key = String(m.key || '');
    if (!/^[\w-]{8,40}$/.test(id) || key.length < 16) return new Response('{"error":"Canal no válido"}', { status: 400 });
    const old = await this.ctx.storage.get('p:' + id);
    if (old && old.key !== key) return new Response('{"error":"Ese canal es de otra persona"}', { status: 409 });
    const prof = { key, name: String(m.name || 'Ciclista').slice(0, 40), kit: m.kit && JSON.stringify(m.kit).length < 3000 ? m.kit : null, priv: m.priv !== false };
    const r = m.race;
    if (r && Array.isArray(r.pts) && r.pts.length > 1 && JSON.stringify(r.pts).length < 200000) {
      prof.race = { ...cleanRace(r), name: String(r.name || '').slice(0, 40), track: String(r.track || 'Recorrido').slice(0, 80), total: +r.total || 0, pts: cleanPts(r.pts) };
    }
    // Código corto para el campo Garmin (se escribe una vez en Garmin Connect en vez del enlace largo). Se conserva
    // mientras el canal sea el mismo. 8 letras/cifras sin las que se confunden (0/O, 1/I): 32^8 ≈ 10^12 combinaciones.
    prof.gc = old?.gc;
    if (!prof.gc) {
      const AB = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      for (let i = 0; i < 5 && !prof.gc; i++) {
        const b = crypto.getRandomValues(new Uint8Array(8)), c = Array.from(b, (x) => AB[x & 31]).join('');
        if (!(await this.ctx.storage.get('gc:' + c))) prof.gc = c;
      }
      if (prof.gc) await this.ctx.storage.put('gc:' + prof.gc, id);
    }
    await this.ctx.storage.put('p:' + id, prof);
    return new Response(JSON.stringify({ ok: true, code: prof.gc || null, race: prof.race ? { ...cleanRace(prof.race), total: prof.race.total, track: prof.race.track } : null }), { status: 200 });
  }
  // ¿Qué carrera hay guardada para este canal? (lo mismo que verá el espectador; sirve para confirmar al usuario que se guardó)
  async raceInfo(url) {
    const id = url.pathname.split('/')[3] || '';
    const prof = /^[\w-]{8,40}$/.test(id) ? await this.ctx.storage.get('p:' + id) : null;
    const r = prof?.race;
    return new Response(JSON.stringify({ ok: true, channel: !!prof, race: r ? { ...cleanRace(r), total: r.total, track: r.track, active: raceNow(r) } : null }),
      { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
  }

  // Una posición de un dispositivo: /live/push/<id>/<clave>?lat=…&lon=… (o JSON de Traccar, o JSON propio del reloj)
  async devicePush(req, url) {
    const [, , , id, key] = url.pathname.split('/');
    const ok = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json' } });
    const prof = /^[\w-]{8,40}$/.test(id || '') ? await this.ctx.storage.get('p:' + id) : null;
    if (!prof || prof.key !== key) return ok({ error: 'Enlace no válido: cópialo de nuevo desde TENAX › Live' }, 403);
    // Datos: parámetros de la dirección, formulario o JSON (Traccar Client nuevo: {location:{coords:{…}}})
    const q = Object.fromEntries(url.searchParams);
    if (req.method === 'POST') {
      const ct = req.headers.get('Content-Type') || '';
      try {
        if (ct.includes('json')) {
          const j = await req.json(), loc = j.location || j, c = loc.coords || loc;
          Object.assign(q, { lat: c.latitude ?? c.lat, lon: c.longitude ?? c.lon, alt: c.altitude ?? c.alt, speed: c.speed, hdg: c.heading ?? c.bearing ?? c.hdg,
            hr: j.hr ?? loc.hr, p: j.p ?? j.power, ts: j.t ?? loc.timestamp ?? j.timestamp, cad: j.cad ?? j.cadence, dist: j.dist ?? j.distance, el: j.el ?? j.elapsed, src: j.src ?? q.src, acc: c.accuracy,
            batt: loc.battery?.level ?? j.battery?.level ?? j.batt ?? q.batt });
        } else if (ct.includes('form')) Object.assign(q, Object.fromEntries(new URLSearchParams(await req.text())));
      } catch { /* se usa lo que haya en la dirección */ }
    }
    let lat = +(q.lat ?? q.latitude), lon = +(q.lon ?? q.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (!lat && !lon)) return ok({ error: 'Faltan lat y lon' }, 400);
    if (this.appOnline(id)) return ok({ ok: true, note: 'La app TENAX ya está emitiendo en este canal' });
    if (+q.acc > 80) return ok({ ok: true, note: 'Posición poco precisa, ignorada' });
    const now = Date.now();
    let s = this.devs.get(id);
    const src = String(q.src || (req.headers.get('User-Agent') || '').match(/traccar|osmand|gpslogger|garmin|locus/i)?.[0] || 'gps').toLowerCase().slice(0, 20);
    // Hora de la posición (si la trae): segundos, milisegundos o fecha ISO (Traccar manda con retraso lo que guardó sin cobertura)
    const tsRaw = q.ts ?? q.timestamp;
    let tsMs = Number.isFinite(+tsRaw) && +tsRaw > 0 ? (+tsRaw > 1e12 ? +tsRaw : +tsRaw * 1000) : Date.parse(tsRaw || '');
    if (!Number.isFinite(tsMs) || tsMs > now + 60000) tsMs = 0;
    // Con varias fuentes en el mismo canal (Traccar + reloj), la posición la da UNA: la primera que llegó, mientras siga
    // mandando (si calla 60 s, la toma la otra). Las demás solo aportan datos (pulso, potencia, cadencia) y recogen mensajes.
    // Y nunca se usa una posición más vieja que la última: así el ciclista no salta atrás ni suma distancia de más.
    // El GPS del campo Garmin cede SIEMPRE ante el móvil (Traccar…): en Edge 530 / Fenix 6 el campo solo puede mandar
    // cada 5 min, así que mientras el móvil haya dado posición en los últimos 5 min, la del Garmin no se usa.
    let posOk = true;
    if (s && s.lat != null) {
      if (tsMs && tsMs < (s.posTs || 0) - 2000) posOk = false;
      if (src === 'garmin' && s.posSrc && s.posSrc !== 'garmin' && now - (s.posAt || 0) < 5 * 60 * 1000) posOk = false;
      else if (src !== 'garmin' && s.posSrc === 'garmin') { /* el móvil toma la posición en cuanto llega */ }
      else if (s.posSrc && src !== s.posSrc && now - (s.posAt || 0) < 60000) posOk = false;
      if (!posOk) { lat = s.lat; lon = s.lon; }
    }
    // Cada cuánto manda este dispositivo (el campo TENAX de los relojes antiguos solo puede cada 5 min)
    // Traccar borra la parte ?… de la dirección al leer el QR: el modo de ahorro va como tramo extra (/live/push/<id>/<clave>/e60)
    const seg = (url.pathname.split('/')[5] || '').match(/^e(\d{1,3})$/);
    const every = Math.max(1, Math.min(600, Math.round(+q.every || (seg ? +seg[1] : 0)))) || 0;
    // Salida nueva: la primera posición, la vuelta tras mucho tiempo parado, o cuando entra en vigor una carrera guardada
    // y el GPS llevaba horas mandando sin parar (si no, la carrera saldría como una salida normal con el tiempo de ayer).
    if (!s || now - s.seen > Math.max(10 * 60 * 1000, endAfter(s)) || (!s.race && raceNow(prof.race, now))) {
      s = { start: now, seen: now, d: 0, home: [lat, lon], src, lat: null, lon: null, t: 0, v: 0, hdg: 0, saved: 0 };
      const race = raceNow(prof.race, now) ? prof.race : null;
      s.race = !!race; s.total = race ? +race.total || 0 : 0;
      this.cheers.delete(id);
      s.name = race?.name || prof.name;
      const info = { mode: 'out', src, name: (race?.name || prof.name), kit: prof.kit, start: now,
        route: race ? { name: race.track, total: race.total, pts: race.pts } : { name: 'Salida en exterior', total: 0, pts: [] } };
      if (race) { info.race = cleanRace(race); this.rr.set(id, { pts: race.pts, idx: null, rd: 0 }); } else this.rr.delete(id);
      await this.ctx.storage.put('h:' + id, info);
      const tr = []; tr.start = now; this.trail.set(id, tr);
      this.devs.set(id, s);
      this.broadcast('w:' + id, { t: 'hello', id, ...info });
      await this.pushList(true);
    }
    // Distancia y velocidad a partir de las posiciones (cada app manda la velocidad en unidades distintas)
    if (s.lat != null && posOk) {
      const step = haversine(s.lat, s.lon, lat, lon), dt = Math.max(1, (now - s.t) / 1000);
      if (step / dt < 35) {
        s.jumps = 0;
        if (step >= 4) { s.d += step; s.hdg = bearingDeg(s.lat, s.lon, lat, lon); }
        const vNow = q.speed != null && url.searchParams.get('speedunit') === 'ms' ? +q.speed : step / dt;
        s.v = Number.isFinite(vNow) ? s.v * 0.4 + vNow * 0.6 : s.v;
      } else if ((s.jumps = (s.jumps || 0) + 1) < 3) { posOk = false; lat = s.lat; lon = s.lon; } // salto ignorado, pero el reloj sigue recibiendo espectadores y mensajes
      // tras 3 saltos seguidos se da por buena la nueva posición (el GPS se había perdido), sin sumar distancia
    }
    if (Number.isFinite(+q.dist) && +q.dist > s.d) s.d = +q.dist; // el reloj sabe su distancia: manda la suya
    if (posOk) { Object.assign(s, { lat, lon, t: now, src }); s.posSrc = src; s.posAt = now; s.posTs = tsMs || now; }
    s.seen = now;
    // Varias fuentes en el mismo canal (p. ej. Traccar en el móvil para la posición + campo TENAX del reloj para
    // datos y mensajes): se recuerda cada cuánto manda cada una y vale la más lenta que siga activa (15 min)
    s.evs = { ...(s.evs || {}), [src]: [every, now] };
    s.every = Math.max(0, ...Object.values(s.evs).filter(([, t]) => now - t < 15 * 60 * 1000).map(([e]) => e || 0));
    // Pulso, potencia y cadencia: si esta fuente no los trae (Traccar), se mantienen los últimos del reloj (6 min)
    for (const k of ['hr', 'p', 'cad', 'el']) {
      if (q[k] != null && q[k] !== '' && Number.isFinite(+q[k]) && (k !== 'el' || +q[k] > 0)) s['k' + k] = [+q[k], now];
      else if (s['k' + k] && now - s['k' + k][1] < 6 * 60 * 1000) q[k] = s['k' + k][0] + (k === 'el' ? (now - s['k' + k][1]) / 1000 : 0);
    }
    const hid = prof.priv && !s.race && haversine(s.home[0], s.home[1], lat, lon) < 400;
    const altRaw = q.alt ?? q.altitude ?? q.ele, alt = altRaw == null || altRaw === '' || !Number.isFinite(+altRaw) ? null : Math.round(+altRaw);
    const st = { d: Math.round(s.d), p: Math.round(+q.p || 0), hr: Math.round(+q.hr || 0), cad: Math.round(+q.cad || 0), v: Math.round(s.v * 100) / 100, g: 0,
      el: Number.isFinite(+q.el) && +q.el > 0 ? Math.round(+q.el) : Math.round((now - s.start) / 1000), pause: false };
    // Batería del móvil (Traccar la manda de 0 a 1; otras apps, en %): quien te sigue sabe si te vas a quedar sin ella
    const bt = +q.batt;
    if (q.batt != null && q.batt !== '' && Number.isFinite(bt) && bt >= 0) s.bat = Math.round(bt <= 1 ? bt * 100 : Math.min(100, bt));
    if (s.bat != null) st.bat = s.bat;
    if (hid) st.hid = true;
    else {
      Object.assign(st, { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, alt, hdg: Math.round(s.hdg) });
      const tr = this.trail.get(id), lp = tr?.[tr.length - 1];
      if (tr && (!lp || st.d - lp[3] >= 15)) { tr.push([st.lat, st.lon, alt, st.d]); if (tr.length > 8000) tr.splice(0, tr.length - 8000); }
    }
    if (s.race) await this.onRace(id, st, lat, lon);
    this.last.set(id, st);
    this.broadcast('w:' + id, { t: 's', id, ...st });
    // Se guarda cada 30 s (si la sala se duerme entre posiciones, se recupera de aquí)
    if (now - s.saved > 30000) { s.saved = now; await this.ctx.storage.put('ds:' + id, s); await this.ctx.storage.put('tr:' + id, this.trail.get(id) || []); }
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 30000);
    await this.pushList(false);
    // En carrera, el reloj enseña también los km que quedan
    const out = { ok: true, viewers: this.ctx.getWebSockets('w:' + id).length, ...(s.race && st.rd != null ? { rem: Math.max(0, Math.round((s.total || 0) - st.rd)), tot: Math.round(s.total || 0) } : {}) };
    if (q.w === '1') { // campo de datos TENAX: subida que viene y perfil (del track de la carrera) y ánimos
      if (s.race && st.rd != null) {
        Object.assign(out, aheadInfo(this.rr.get(id)?.pts, st.rd));
        // Detalle fino de lo que viene: próximos 6 km cada 100 m (las rampas cortas no se pierden)
        const FP = this.rr.get(id)?.pts;
        if (FP?.length > 1 && !FP.every((p) => p[2] == null)) {
          const tot = FP[FP.length - 1][3], pn = [];
          for (let d = st.rd; d <= Math.min(tot, st.rd + 6000); d += 100) pn.push(Math.round(eleAt(FP, d) ?? 0));
          if (pn.length > 2) out.pn = pn;
        }
      }
      // Perfil COMPLETO de la ruta, una sola vez (pa=1): el campo lo guarda y se sitúa con la distancia que le falta según
      // el propio Edge (ruta cargada en el aparato), sin depender de la cobertura. Máx. 600 puntos (≈3 KB).
      const RP = this.rr.get(id)?.pts;
      if (q.pa === '1' && s.race && RP?.length > 1 && !RP.every((p) => p[2] == null)) {
        const tot = RP[RP.length - 1][3], ps = Math.max(250, Math.ceil(tot / 599 / 50) * 50), pa = [];
        for (let d = 0; d <= tot && pa.length < 600; d += ps) pa.push(Math.round(eleAt(RP, d) ?? 0));
        Object.assign(out, { pa, ps, pt: Math.round(tot) });
      }
      const ch = this.cheers.get(id) || s.ch;
      out.ch = { n: ch?.n || 0, nm: ch?.nm || '', k: ch?.k || 0, q: ch?.q || [] };
    }
    return ok(out);
  }

  // Cada 30 s: un dispositivo que lleva 20 s callado sale «en pausa»; a los 5 min la salida termina.
  async alarm() {
    const now = Date.now();
    for (const [id, s] of this.devs) {
      const quiet = now - s.seen;
      if (quiet > endAfter(s)) {
        this.devs.delete(id); this.trail.delete(id);
        await this.ctx.storage.delete(['ds:' + id, 'tr:' + id]);
        await this.gone(id);
      } else if (quiet > Math.max(20000, (s.every || 0) * 1500)) {
        const st = { d: s.d || 0, el: Math.round((s.seen - s.start) / 1000), ...(s.rd != null ? { rd: s.rd } : {}), ...(this.last.get(id) || {}), v: 0, pause: true };
        this.last.set(id, st);
        this.broadcast('w:' + id, { t: 's', id, ...st });
      }
    }
    if (this.devs.size) await this.ctx.storage.setAlarm(now + 30000);
    await this.pushList(true);
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/online/')) return this.on.fetch(req, url);
    if (url.pathname.startsWith('/live/push/')) return this.devicePush(req, url);
    if (url.pathname.startsWith('/live/g/')) { // código corto del campo Garmin → su canal
      const code = (url.pathname.split('/')[3] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const id = /^[A-Z0-9]{8}$/.test(code) ? await this.ctx.storage.get('gc:' + code) : null;
      const prof = id ? await this.ctx.storage.get('p:' + id) : null;
      if (!prof || prof.gc !== code) return new Response(JSON.stringify({ error: 'Código no válido: cópialo de nuevo desde TENAX › Live' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const u = new URL(url); u.pathname = `/live/push/${id}/${prof.key}`;
      return this.devicePush(req, u);
    }
    if (url.pathname.startsWith('/live/device')) return this.deviceRegister(req);
    if (url.pathname.startsWith('/live/race/')) return this.raceInfo(url);
    if (url.pathname.startsWith('/live/chat/')) return this.chatOwner(req, url);
    if (url.pathname.startsWith('/live/notify/')) return this.notifyOwner(req, url);
    const role = url.searchParams.get('role');
    const id = (url.searchParams.get('id') || '').slice(0, 40);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (role === 'rider') {
      const key = url.searchParams.get('key') || '';
      if (!/^[\w-]{8,40}$/.test(id) || key.length < 16) return new Response('Datos de emisión no válidos', { status: 400 });
      const old = this.ctx.getWebSockets('r:' + id);
      for (const ws of old) {
        if (ws.deserializeAttachment()?.key !== key) return new Response('Ese canal ya está emitiendo', { status: 409 });
        try { ws.close(4000, 'Sustituido por una conexión nueva'); } catch { /* ya cerrado */ }
      }
      if (!old.length && this.ctx.getWebSockets('rider').length >= MAX_RIDERS) return new Response('Hay demasiados directos ahora mismo', { status: 503 });
      this.ctx.acceptWebSocket(server, ['rider', 'r:' + id]);
      if ((await this.ctx.storage.get('ck:' + id)) !== key) await this.ctx.storage.put('ck:' + id, key); // para que el dueño lea luego sus mensajes
      server.serializeAttachment({ role: 'rider', id, key, hello: false });
    } else {
      if (this.ctx.getWebSockets('viewer').length >= MAX_VIEWERS) return new Response('Demasiados espectadores', { status: 503 });
      const watch = /^[\w-]{8,40}$/.test(id) ? id : null;
      this.ctx.acceptWebSocket(server, ['viewer', watch ? 'w:' + id : 'lobby']);
      server.serializeAttachment({ role: 'viewer', watch });
      if (watch) {
        const info = this.online(watch) ? await this.ctx.storage.get('h:' + watch) : null;
        if (info) {
          this.send(server, { t: 'hello', id: watch, ...info });
          if (this.last.has(watch)) this.send(server, { t: 's', id: watch, ...this.last.get(watch) });
          if (this.trail.get(watch)?.length) this.send(server, { t: 'trail', id: watch, pts: this.trail.get(watch) });
          this.send(server, { t: 'chatlog', id: watch, off: await this.chat.isOff(watch), items: this.chat.recent(watch) });
        } else this.send(server, { t: 'off', id: watch });
        this.tellViewers(watch);
      } else this.send(server, await this.list());
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  appOnline(id) { return this.ctx.getWebSockets('r:' + id).some((ws) => ws.deserializeAttachment()?.hello); }
  online(id) { return this.appOnline(id) || !!this.devs.get(id); }
  send(ws, msg) { try { ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch { /* cerrado */ } }
  broadcast(tag, msg) { const s = JSON.stringify(msg); for (const ws of this.ctx.getWebSockets(tag)) this.send(ws, s); }

  async list() {
    const riders = [];
    for (const ws of this.ctx.getWebSockets('rider')) {
      const a = ws.deserializeAttachment();
      if (!a?.hello) continue;
      const l = this.last.get(a.id) || {};
      riders.push({ id: a.id, mode: a.mode || 'in', name: a.name, route: a.routeName, total: a.total, color: a.color, start: a.start, d: l.d || 0, el: l.el || 0, p: l.p || 0, pause: !!l.pause, viewers: this.ctx.getWebSockets('w:' + a.id).length,
        ...(a.race ? { race: { event: a.ev, bib: a.bib }, rd: l.rd || 0 } : {}) });
    }
    for (const [id, s] of this.devs) {
      if (this.appOnline(id)) continue;
      const info = await this.ctx.storage.get('h:' + id);
      if (!info) continue;
      const l = this.last.get(id) || {};
      riders.push({ id, mode: 'out', src: s.src, name: info.name, route: info.route.name, total: info.race ? info.route.total : 0, color: String(info.kit?.m || '').slice(0, 9), start: s.start, d: l.d || 0, el: l.el || 0, p: l.p || 0, pause: !!l.pause, viewers: this.ctx.getWebSockets('w:' + id).length,
        ...(info.race ? { race: info.race, rd: l.rd || 0 } : {}) });
    }
    riders.sort((x, y) => x.start - y.start);
    return { t: 'list', riders };
  }
  async pushList(force) {
    const now = Date.now();
    if (!force && now - this.listAt < 5000) return;
    this.listAt = now;
    if (this.ctx.getWebSockets('lobby').length) this.broadcast('lobby', await this.list());
  }
  tellViewers(id) {
    const n = this.ctx.getWebSockets('w:' + id).length;
    for (const ws of this.ctx.getWebSockets('r:' + id)) this.send(ws, { t: 'viewers', n });
  }

  async webSocketMessage(ws, raw) {
    const a = ws.deserializeAttachment();
    if (a?.role === 'on') return this.on.message(ws, a, raw);
    if (a?.role === 'viewer' && a.watch && typeof raw === 'string' && raw.length < 900) return raw.includes('"chat"') ? this.onChat(ws, a, raw) : this.onCheer(ws, a, raw);
    if (a?.role !== 'rider' || typeof raw !== 'string' || raw.length > MAX_HELLO) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 's') {
      if (!a.hello) return;
      const st = { d: +m.d || 0, p: +m.p || 0, hr: +m.hr || 0, cad: +m.cad || 0, v: +m.v || 0, g: +m.g || 0, el: +m.el || 0, pause: !!m.pause, wx: typeof m.wx === 'string' ? m.wx.slice(0, 40) : undefined };
      if (a.mode === 'out') {
        const lat = +m.lat, lon = +m.lon;
        if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) {
          Object.assign(st, { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, alt: m.alt == null || !Number.isFinite(+m.alt) ? null : Math.round(+m.alt), hdg: Math.round(+m.hdg || 0) });
          const tr = this.trail.get(a.id), lp = tr?.[tr.length - 1];
          if (tr && (!lp || st.d - lp[3] >= 15)) { tr.push([st.lat, st.lon, st.alt, Math.round(st.d)]); if (tr.length > 8000) tr.splice(0, tr.length - 8000); }
          if (a.race) await this.onRace(a.id, st, lat, lon);
        } else { st.hid = true; if (a.race) st.rd = this.last.get(a.id)?.rd || 0; } // zona privada: sin posición
      }
      // clasificación (solo rodillo): va al espectador solo cuando llega; la última se guarda para quien entre después
      const rk = a.mode === 'out' ? undefined : cleanRk(m.rk);
      if (rk) st.rk = rk;
      const wk = a.mode === 'out' ? undefined : cleanWk(m.wk);
      if (wk) st.wk = wk;
      // lo que se guarda para quien entre después: la última clasificación y la última estructura del entrenamiento
      const pv = this.last.get(a.id), keep = { ...st };
      if (!rk && pv?.rk) keep.rk = pv.rk;
      if (st.wk && !st.wk.wp && pv?.wk?.wp) keep.wk = { ...st.wk, wp: pv.wk.wp };
      this.last.set(a.id, keep);
      this.broadcast('w:' + a.id, { t: 's', id: a.id, ...st });
      await this.pushList(false);
    } else if (m.t === 'hello') {
      const r = m.route || {};
      const pts = cleanPts(r.pts);
      const info = {
        mode: m.mode === 'out' ? 'out' : 'in',
        name: String(m.name || 'Ciclista').slice(0, 40),
        kit: m.kit && typeof m.kit === 'object' && JSON.stringify(m.kit).length < 3000 ? m.kit : null,
        route: { name: String(r.name || 'Ruta').slice(0, 80), total: +r.total || 0, pts, hide: Array.isArray(r.hide) ? r.hide.slice(0, 2).map(Number) : null },
        start: +m.start || Date.now(),
      };
      const race = info.mode === 'out' && m.race && pts.length > 1 ? cleanRace(m.race) : null;
      if (race) { info.race = race; this.rr.set(a.id, { pts, idx: null, rd: this.trail.get(a.id)?.start === info.start ? this.last.get(a.id)?.rd || 0 : 0 }); } else this.rr.delete(a.id);
      await this.ctx.storage.put('h:' + a.id, info);
      // Salida nueva: recorrido vacío. Si es la misma salida que vuelve tras un corte de cobertura, se conserva.
      if (this.trail.get(a.id)?.start !== info.start) { const tr = []; tr.start = info.start; this.trail.set(a.id, tr); this.cheers.delete(a.id); }
      ws.serializeAttachment({ ...a, hello: true, mode: info.mode, name: info.name, routeName: info.route.name, total: info.route.total, color: String(m.kit?.m || '').slice(0, 9), start: info.start,
        race: !!race, ev: race?.event || '', bib: race?.bib || '' });
      if (info.mode !== 'out') this.last.delete(a.id);
      this.broadcast('w:' + a.id, { t: 'hello', id: a.id, ...info });
      if (this.trail.get(a.id)?.length) this.broadcast('w:' + a.id, { t: 'trail', id: a.id, pts: this.trail.get(a.id) });
      this.tellViewers(a.id);
      await this.pushList(true);
    } else if (m.t === 'bye') {
      ws.serializeAttachment({ ...a, hello: false });
      this.trail.delete(a.id);
      await this.gone(a.id);
    }
  }

  // Un espectador anima al ciclista (como mucho uno cada 10 s por espectador). Lo ve el directo y lo nota el reloj.
  async onCheer(ws, a, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t !== 'cheer' || !this.online(a.watch)) return;
    const now = Date.now();
    if (now - (a.cheerAt || 0) < 10000) return;
    ws.serializeAttachment({ ...a, cheerAt: now });
    const rawName = String(m.name || '');
    const nm = /https?:|www\.|\.(com|es|net|org)\b|@/i.test(rawName) ? '' : rawName.replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16); // solo un nombre: sin enlaces ni símbolos
    // Mensaje corto de una lista cerrada (0 ¡Ánimo! · 1 Suerte · 2 Ya lo tienes · 3 Qué animal · 4 Increíble ·
    // 5 Tiempazo · 6 Vas bien · 7 Vamos · 8 A tope · 9 Disfruta): solo viaja el número, sin texto libre
    const k = Math.max(0, Math.min(CHEER_MAX, Math.round(+m.k || 0)));
    // Si la sala se durmió, el contador sigue desde lo guardado con la salida (si no, el reloj creería que ya los vio)
    const c = this.cheers.get(a.watch) || (this.devs.get(a.watch)?.ch ? { ...this.devs.get(a.watch).ch } : { n: 0, nm: '', k: 0 });
    c.n++; c.nm = nm; c.k = k;
    c.q = [...(c.q || []), [c.n, k, nm]].slice(-8); // los últimos 8: el reloj los agrupa y enseña de uno en uno
    this.cheers.set(a.watch, c);
    const ds = this.devs.get(a.watch);
    if (ds) { ds.ch = { ...c }; await this.ctx.storage.put('ds:' + a.watch, ds); }
    const msg = { t: 'cheer', id: a.watch, n: c.n, name: nm, k };
    if (!(await this.chat.isOff(a.watch))) { // los ánimos rápidos también quedan guardados en el chat
      const row = this.chat.add(a.watch, this.chatSession(a.watch, await this.ctx.storage.get('h:' + a.watch)), nm, 'c', k, now);
      if (row) { msg.i = row.i; msg.ts = row.ts; this.tell(a.watch, nm, 'c', k); }
    }
    this.broadcast('w:' + a.watch, msg);
    for (const r of this.ctx.getWebSockets('r:' + a.watch)) this.send(r, msg);
  }

  // ---------- chat del directo (chat.js) ----------
  // La salida a la que pertenece un mensaje: su hora de inicio (la de la app, o la del GPS o reloj)
  chatSession(id, info) { return Math.round(+this.devs.get(id)?.start || +info?.start || 0); }
  async onChat(ws, a, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t !== 'chat' || !this.online(a.watch)) return;
    if (await this.chat.isOff(a.watch)) return this.send(ws, { t: 'chatno', why: 'off' });
    const now = Date.now(), next = this.chat.pace(a, now);
    if (!next) return this.send(ws, { t: 'chatno', why: 'fast' });
    const what = this.chat.parse(m);
    if (!what) return this.send(ws, { t: 'chatno', why: 'text' });
    ws.serializeAttachment(next);
    const row = this.chat.add(a.watch, this.chatSession(a.watch, await this.ctx.storage.get('h:' + a.watch)), cleanName(m.name), what[0], what[1], now);
    if (!row) return this.send(ws, { t: 'chatno', why: 'full' });
    const msg = { t: 'chat', id: a.watch, ...row };
    this.broadcast('w:' + a.watch, msg);
    if (row.g) return; // charla entre espectadores: ni aviso al reloj ni cartel en la app del ciclista
    this.tell(a.watch, row.name, what[0], what[1]);
    for (const r of this.ctx.getWebSockets('r:' + a.watch)) this.send(r, msg);
  }
  // Aviso al móvil del ciclista (y de ahí a su reloj). Nunca frena ni rompe el chat.
  tell(ch, name, kind, v) { try { this.ctx.waitUntil(this.avisos.notify(ch, name, kind, v).catch(() => {})); } catch { /* sin avisos */ } }
  // El dueño activa, prueba o quita los avisos de su canal. Un canal que aún no ha emitido queda ligado a la primera clave que llega.
  async notifyOwner(req, url) {
    const keyOk = async (ch, key) => {
      if (key.length < 16 || key.length > 64) return false;
      const prof = await this.ctx.storage.get('p:' + ch), ck = await this.ctx.storage.get('ck:' + ch);
      if (!prof && !ck) { await this.ctx.storage.put('ck:' + ch, key); return true; }
      return prof?.key === key || ck === key;
    };
    try { return await this.avisos.handle(req, url, keyOk); } catch (e) { return new Response(JSON.stringify({ error: 'Fallo de los avisos: ' + e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }); }
  }
  // El dueño del canal (con su clave) lee, borra o apaga el chat; los cambios se avisan a quien esté mirando
  async chatOwner(req, url) {
    const keyOk = async (ch, key) => key.length >= 16 && ((await this.ctx.storage.get('p:' + ch))?.key === key || (await this.ctx.storage.get('ck:' + ch)) === key);
    const r = await this.chat.owner(req, url, keyOk);
    if (r instanceof Response) return r;
    if (r.changed) this.broadcast('w:' + r.ch, { t: 'chatmod', id: r.ch, ...r.changed });
    return r.res;
  }

  // Sitúa la posición sobre el track de la carrera (si la sala se durmió, el track se recupera de lo guardado)
  async onRace(id, st, lat, lon) {
    let rr = this.rr.get(id);
    if (!rr) {
      const info = await this.ctx.storage.get('h:' + id);
      if (!info?.race || !(info.route?.pts?.length > 1)) return;
      rr = { pts: info.route.pts, idx: null, rd: this.last.get(id)?.rd || this.devs.get(id)?.rd || 0 };
      this.rr.set(id, rr);
    }
    const sn = snapRace(rr, lat, lon);
    if (sn && sn.e < 150) { rr.rd = Math.round(sn.d); st.off = false; } else st.off = true;
    st.rd = rr.rd || 0;
    const ds = this.devs.get(id); if (ds) ds.rd = st.rd; // se guarda con la salida del dispositivo (por si la sala se duerme)
  }

  async gone(id) {
    if (this.online(id)) return;
    this.last.delete(id);
    this.rr.delete(id);
    this.cheers.delete(id);
    await this.ctx.storage.delete('h:' + id);
    this.broadcast('w:' + id, { t: 'end', id });
    await this.pushList(true);
  }

  async webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    if (a?.role === 'on') this.on.close(ws);
    try { ws.close(1000, 'Fin'); } catch { /* ya cerrado */ }
    if (a?.role === 'rider') await this.gone(a.id);
    else if (a?.watch) this.tellViewers(a.watch);
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }
}
