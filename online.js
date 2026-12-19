// TENAX Indoor · Modo online por ruta.
// Quien activa «Online» y sale a una ruta entra en la sala de esa ruta (la sala es la huella del recorrido: no hay
// servidores que crear ni que buscar). Cada 2 s manda dónde va (metros, velocidad, vatios, cadencia) y recibe dónde
// van los demás. Vive dentro de la misma sala que TENAX Live (un solo Durable Object despierto = plan gratuito).
//
// Lo que se guarda: nada de las posiciones (solo en memoria). En disco, solo las salidas en grupo programadas.
// Lo que NO se manda nunca: el trazado. La sala es un código de 12 letras sacado del recorrido; de una ruta propia
// no se publica ni el nombre (solo la ven quienes tienen ese mismo recorrido en su aparato).

const MAX_ALL = 400;        // conectados a la vez en todo el online
const SHARD = 50;           // ciclistas por grupo dentro de una ruta (si se llena, se abre otro grupo solo)
const MAX_MEETS = 300, MEETS_PER_USER = 3, MEET_MAX_AHEAD = 14 * 86400e3, MEET_KEEP = 2 * 3600e3;
const SNAP_MS = 1500, STALE_MS = 30000;
const FL_PAUSE = 1, FL_UNVER = 2, FL_FIN = 4, FL_SIM = 8, FL_MECH = 16; // en pausa · sin validar · en meta · sin rodillo (potencia simulada) · rodillo mecánico con sensor de velocidad
// FL_MECH va SIEMPRE junto a FL_SIM: una app que no conozca el bit 16 ve a ese ciclista como «sin rodillo», que es lo que era hasta ahora.
const KEY_RE = /^[a-z0-9]{8,16}$/, ID_RE = /^[\w-]{8,40}$/;

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const num = (x, a, b, d = 0) => { x = +x; return Number.isFinite(x) ? clamp(x, a, b) : d; };
const text = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

function cleanKit(k) {
  if (!k || typeof k !== 'object') return null;
  const out = {}; let n = 0;
  for (const [s, id] of Object.entries(k)) {
    if (n >= 16) break;
    if (/^[a-z_]{2,20}$/.test(s) && typeof id === 'string' && /^[\w-]{1,40}$/.test(id)) { out[s] = id; n++; }
  }
  return JSON.stringify(out).length <= 800 ? out : null;
}

export class OnlineHub {
  constructor(ctx) {
    this.ctx = ctx;
    this.st = new Map();    // sid -> { d, v, p, cad, fl, at, ... } (solo en memoria)
    this.grp = null;        // 'sala#grupo' -> Map(sid -> { ws, a }); se rehace sola si la sala se durmió
    this.rate = new Map();  // id -> [inicio de la ventana, mensajes]
    this.meets = null;      // salidas en grupo (se leen del disco la primera vez)
    this.roomsAt = 0; this.roomsBody = null;
  }

  socks(tag = 'online') { return this.ctx.getWebSockets(tag); }
  send(ws, msg) { try { ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch { /* cerrado */ } }
  groups() {
    if (!this.grp) {
      this.grp = new Map();
      for (const ws of this.socks()) { const a = ws.deserializeAttachment(); if (a?.room && a.sid) this.group(a.room, a.sh).set(a.sid, { ws, a }); }
    }
    return this.grp;
  }
  group(room, sh) { const g = this.groups(), k = room + '#' + sh; let m = g.get(k); if (!m) g.set(k, m = new Map()); return m; }

  // ---------- HTTP ----------
  async fetch(req, url) {
    const p = url.pathname.replace(/\/+$/, '');
    if (p === '/online/ws') return this.connect(req, url);
    if (p === '/online/rooms') return json(await this.rooms());
    if (p === '/online/meet' && req.method === 'POST') return this.meetCreate(req);
    if (p === '/online/meet/join' && req.method === 'POST') return this.meetJoin(req);
    if (p === '/online/meet/del' && req.method === 'POST') return this.meetDel(req);
    return json({ error: 'No existe' }, 404);
  }

  connect(req, url) {
    const id = url.searchParams.get('id') || '', key = url.searchParams.get('key') || '';
    if (!ID_RE.test(id) || key.length < 16 || key.length > 80) return new Response('Datos no válidos', { status: 400 });
    for (const ws of this.socks('ou:' + id)) { // la misma persona desde otra pestaña o tras un corte: la conexión nueva sustituye a la vieja
      if (ws.deserializeAttachment()?.key !== key) return new Response('Esa identidad ya está en uso', { status: 409 });
      this.leave(ws);
      try { ws.close(4000, 'Sustituido por una conexión nueva'); } catch { /* ya cerrado */ }
    }
    if (this.socks().length >= MAX_ALL) return new Response('El online está lleno ahora mismo', { status: 503 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['online', 'ou:' + id]);
    server.serializeAttachment({ role: 'on', id, key });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- WebSocket ----------
  message(ws, a, raw) {
    if (typeof raw !== 'string' || raw.length > 4000) return;
    const now = Date.now();
    // freno a quien inunda: más de 40 mensajes en 10 s y se le corta
    let r = this.rate.get(a.id);
    if (!r || now - r[0] > 10000) this.rate.set(a.id, r = [now, 0]);
    if (++r[1] > 40) { this.leave(ws); try { ws.close(4008, 'Demasiados mensajes'); } catch { /* */ } return; }
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 's') return this.onState(ws, a, m, now);
    if (m.t === 'join') return this.onJoin(ws, a, m, now);
    if (m.t === 'leave') return this.leave(ws);
  }

  peerOf(a) { return { sid: a.sid, name: a.name, cc: a.cc, sex: a.sex, kg: a.kg, tot: a.total, kit: a.kit || null }; }
  newState(a, now) { return { d: 0, v: 0, p: 0, cad: 0, fl: a.uv ? FL_UNVER : 0, at: 0, bad: 0, E: [[now, 0]], J: 0, d30: 0, t30: 0 }; }

  onJoin(ws, a, m, now) {
    const room = String(m.room || '');
    if (!KEY_RE.test(room)) return this.send(ws, { t: 'err', code: 'room' });
    if (a.room) this.leave(ws);
    const kg = +m.kg, kgOk = kg >= 40 && kg <= 150;
    a = { role: 'on', id: a.id, key: a.key,
      name: text(m.name, 24) || 'Ciclista', cc: /^[A-Z]{2}$/.test(m.cc) ? m.cc : '', sex: m.sex === 'mujer' ? 'mujer' : 'hombre',
      kg: kgOk ? Math.round(kg * 10) / 10 : 75, uv: kgOk ? 0 : 1, // peso fuera de lo normal: «sin validar»
      kit: cleanKit(m.kit), rn: text(m.route?.name, 60), src: /^[\w-]{1,24}$/.test(m.route?.src || '') ? m.route.src : '',
      total: Math.round(num(m.route?.total, 0, 2e6)) };
    // grupo dentro de la ruta: el primero con sitio (o el suyo de antes, si vuelve tras un corte y aún cabe)
    let sh = Number.isInteger(m.sh) && m.sh >= 0 && m.sh < 20 && this.group(room, m.sh).size < SHARD ? m.sh : 0;
    while (this.group(room, sh).size >= SHARD) sh++;
    a.room = room; a.sh = sh;
    a.sid = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => (x % 36).toString(36)).join('');
    if (JSON.stringify(a).length > 1900) a.kit = null; // lo que va pegado al WebSocket no puede pasar de 2 KB
    ws.serializeAttachment(a);
    const g = this.group(room, sh), me = { t: 'peer', ...this.peerOf(a), uv: a.uv }, peers = [];
    const s = JSON.stringify(me);
    for (const o of g.values()) { peers.push({ ...this.peerOf(o.a), uv: (this.st.get(o.a.sid)?.fl & FL_UNVER) || o.a.uv ? 1 : 0 }); this.send(o.ws, s); }
    g.set(a.sid, { ws, a });
    this.st.set(a.sid, this.newState(a, now));
    this.send(ws, { t: 'welcome', sid: a.sid, room, sh, peers, now, uv: a.uv });
    this.roomsAt = 0;
  }

  leave(ws) {
    const a = ws.deserializeAttachment();
    if (!a?.room || !a.sid) return;
    const g = this.group(a.room, a.sh);
    g.delete(a.sid); this.st.delete(a.sid);
    if (!g.size) this.grp.delete(a.room + '#' + a.sh);
    const s = JSON.stringify({ t: 'gone', sid: a.sid });
    for (const o of g.values()) this.send(o.ws, s);
    try { ws.serializeAttachment({ role: 'on', id: a.id, key: a.key }); } catch { /* ya cerrado */ }
    this.roomsAt = 0;
  }
  close(ws) { const a = ws.deserializeAttachment(); this.leave(ws); if (a?.id && !this.socks('ou:' + a.id).some((o) => o !== ws)) this.rate.delete(a.id); }

  // Media de vatios de los últimos `sec` segundos (o null si aún no lleva tanto)
  avgW(s, now, sec) {
    const E = s.E, t0 = now - sec * 1000;
    if (E[0][0] > t0 + 1500) return null;
    let i = 0; while (i + 1 < E.length && E[i + 1][0] <= t0) i++;
    const dt = (now - E[i][0]) / 1000;
    return dt > 0 ? (s.J - E[i][1]) / dt : null;
  }

  onState(ws, a, m, now) {
    if (!a.room || !a.sid) return;
    const g = this.group(a.room, a.sh);
    if (!g.has(a.sid)) g.set(a.sid, { ws, a });
    let s = this.st.get(a.sid);
    if (!s) this.st.set(a.sid, s = this.newState(a, now)); // la sala se durmió: se rehace con lo que llega
    const dt = (now - s.at) / 1000;
    if (dt < 0.8) return; // más de un dato por segundo no se admite
    const d = num(m.d, 0, 2e6), v = num(m.v, 0, 40), p = Math.round(num(m.p, 0, 3000)), cad = Math.round(num(m.cad, 0, 250));
    const pause = !!m.pause, fin = !!m.fin;
    let unver = (s.fl & FL_UNVER) !== 0;
    if (s.at && dt < 15 && !unver) {
      // 1) Saltos: avanzar más deprisa de lo que nadie baja un puerto, o ir hacia atrás (salvo empezar de nuevo).
      const dd = d - s.d;
      //    Con mala cobertura los datos llegan a trompicones (dos seguidos): por eso el margen de 150 m antes de contar un salto.
      if (dd > 30 * dt + 150) s.bad += 3;
      else if (dd < -30 && d > 150) s.bad += 2;
      s.d30 += Math.max(0, dd); s.t30 += dt;
      if (s.t30 >= 30) { if (s.d30 / s.t30 > 27.5) s.bad += 3; else if (s.bad > 0) s.bad = Math.max(0, s.bad - 0.5); s.d30 = s.t30 = 0; } // 99 km/h de media medio minuto
      // 2) Vatios por kilo que no da nadie: por encima de los mejores profesionales del mundo en 5 s, 1, 5 y 20 minutos.
      s.J += p * dt; s.E.push([now, s.J]);
      while (s.E.length > 2 && now - s.E[1][0] > 1200e3) s.E.shift();
      const lim = [[5, 24], [60, 11.5], [300, 8], [1200, 6.8]];
      for (const [sec, top] of lim) { const w = this.avgW(s, now, sec); if (w != null && w / a.kg > top) { s.bad += 3; break; } }
      if (s.bad >= 3) unver = true;
    } else if (!s.at || dt >= 15) { s.E = [[now, s.J]]; s.d30 = s.t30 = 0; } // tras un corte no se compara con lo de antes
    // c: la hora (del puente) a la que el aparato tomó el dato. Con mala cobertura llega tarde: ese retraso (hasta 3 s)
    // se suma a la antigüedad para que los demás lo coloquen donde irá ya, no donde estaba.
    const lag = Number.isFinite(+m.c) ? clamp(now - +m.c, 0, 3000) : 0;
    Object.assign(s, { d, v: pause ? 0 : v, p, cad, at: now, lag, fl: (pause ? FL_PAUSE : 0) | (unver ? FL_UNVER : 0) | (fin ? FL_FIN : 0) | (m.sim || m.mech ? FL_SIM : 0) | (m.mech ? FL_MECH : 0) });
    if (now - (s.snapAt || 0) >= SNAP_MS) {
      s.snapAt = now;
      const list = [];
      for (const o of g.values()) {
        if (o.a.sid === a.sid) continue;
        const q = this.st.get(o.a.sid);
        if (!q || !q.at || now - q.at > STALE_MS) continue;
        list.push([o.a.sid, Math.round(q.d * 10) / 10, Math.round(q.v * 100) / 100, q.p, q.cad, q.fl, now - q.at + (q.lag || 0)]);
      }
      this.send(ws, { t: 'snap', r: list, uv: unver ? 1 : 0 });
    }
  }

  // ---------- Quién hay en cada ruta ----------
  async loadMeets() {
    if (!this.meets) { this.meets = new Map(); for (const [k, v] of await this.ctx.storage.list({ prefix: 'meet:' })) this.meets.set(k.slice(5), v); }
    const now = Date.now(), dead = [];
    for (const [id, m] of this.meets) if (now > m.at + MEET_KEEP) dead.push(id);
    if (dead.length) { for (const id of dead) this.meets.delete(id); await this.ctx.storage.delete(dead.map((id) => 'meet:' + id)); }
    return this.meets;
  }
  pubMeet(m) { return { id: m.id, room: m.room, at: m.at, by: m.by, n: m.who.length, ...(m.src ? { name: m.name, src: m.src } : {}), total: m.total }; }

  async rooms() {
    const now = Date.now();
    if (this.roomsBody && now - this.roomsAt < 5000) return this.roomsBody;
    const R = new Map(); let total = 0;
    for (const g of this.groups().values()) for (const { a } of g.values()) {
      total++;
      let r = R.get(a.room);
      if (!r) R.set(a.room, r = { key: a.room, n: 0, total: a.total });
      r.n++;
      if (a.src && !r.src) { r.src = a.src; r.name = a.rn; } // de una ruta propia no se publica el nombre
    }
    const meets = [...(await this.loadMeets()).values()].map((m) => this.pubMeet(m)).sort((x, y) => x.at - y.at);
    this.roomsAt = now;
    return this.roomsBody = { now, total, rooms: [...R.values()].sort((x, y) => y.n - x.n).slice(0, 200), meets };
  }

  // ---------- Salidas en grupo ----------
  async meetCreate(req) {
    let m; try { m = await req.json(); } catch { return json({ error: 'JSON no válido' }, 400); }
    const id = String(m.id || ''), key = String(m.key || ''), room = String(m.room || ''), at = Math.round(+m.at);
    if (!ID_RE.test(id) || key.length < 16 || key.length > 80 || !KEY_RE.test(room)) return json({ error: 'Datos no válidos' }, 400);
    const now = Date.now();
    if (!(at > now + 4 * 60e3 && at < now + MEET_MAX_AHEAD)) return json({ error: 'La salida tiene que ser dentro de 5 minutos como pronto y de 14 días como tarde' }, 400);
    const meets = await this.loadMeets();
    const own = await ownerTag(id, key);
    let mine = 0;
    for (const x of meets.values()) {
      if (x.own === own) mine++;
      if (x.room === room && Math.abs(x.at - at) < 20 * 60e3) return json({ error: 'Ya hay una salida en esa ruta a esa hora: apúntate a ella', meet: this.pubMeet(x) }, 409);
    }
    if (mine >= MEETS_PER_USER) return json({ error: 'Ya tienes 3 salidas programadas' }, 429);
    if (meets.size >= MAX_MEETS) return json({ error: 'Hay demasiadas salidas programadas ahora mismo' }, 503);
    const src = /^[\w-]{1,24}$/.test(m.src || '') ? m.src : '';
    const meet = { id: Array.from(crypto.getRandomValues(new Uint8Array(5)), (x) => (x % 36).toString(36)).join('') + (now % 1296).toString(36).padStart(2, '0'),
      room, at, by: text(m.by, 24) || 'Ciclista', name: text(m.name, 60), src, total: Math.round(num(m.total, 0, 2e6)), own, who: [own] };
    meets.set(meet.id, meet);
    await this.ctx.storage.put('meet:' + meet.id, meet);
    this.roomsAt = 0;
    return json({ ok: true, meet: this.pubMeet(meet) });
  }
  async meetJoin(req) {
    let m; try { m = await req.json(); } catch { return json({ error: 'JSON no válido' }, 400); }
    const id = String(m.id || ''), key = String(m.key || '');
    if (!ID_RE.test(id) || key.length < 16 || key.length > 80) return json({ error: 'Datos no válidos' }, 400);
    const meet = (await this.loadMeets()).get(String(m.meet || ''));
    if (!meet) return json({ error: 'Esa salida ya no existe' }, 404);
    const me = await ownerTag(id, key), i = meet.who.indexOf(me);
    if (m.leave) { if (i >= 0 && me !== meet.own) meet.who.splice(i, 1); }
    else if (i < 0) { if (meet.who.length >= 200) return json({ error: 'La salida está completa' }, 409); meet.who.push(me); }
    await this.ctx.storage.put('meet:' + meet.id, meet);
    this.roomsAt = 0;
    return json({ ok: true, meet: this.pubMeet(meet) });
  }
  async meetDel(req) {
    let m; try { m = await req.json(); } catch { return json({ error: 'JSON no válido' }, 400); }
    const meets = await this.loadMeets(), meet = meets.get(String(m.meet || ''));
    if (!meet) return json({ ok: true });
    if (meet.own !== await ownerTag(String(m.id || ''), String(m.key || ''))) return json({ error: 'Solo puede borrarla quien la creó' }, 403);
    meets.delete(meet.id);
    await this.ctx.storage.delete('meet:' + meet.id);
    this.roomsAt = 0;
    return json({ ok: true });
  }
}

// Quién creó o se apuntó a una salida: una huella de su identidad (no se guarda ni el id ni la clave)
async function ownerTag(id, key) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id + '\n' + key)));
  return Array.from(h.slice(0, 9), (x) => x.toString(16).padStart(2, '0')).join('');
}
