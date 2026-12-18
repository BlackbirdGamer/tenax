// TENAX Live · chat del directo con mensajes guardados.
// Cualquier espectador escribe con el nombre que ponga en ese momento (sin registro): texto corto, un sticker de la
// lista cerrada o un ánimo rápido. Todos los que ven el directo lo reciben al instante y queda guardado con su hora
// (con segundos) para que el ciclista lo lea después en TENAX › Live › Mensajes.
// Vive dentro de la sala LiveLobby (misma base SQLite): tabla «chat». Solo el dueño del canal (con su clave) puede
// leer el historial entero, borrar mensajes o apagar el chat.
const MAX_TEXT = 140;          // letras por mensaje
const GAP_MS = 3000;           // un mensaje cada 3 s por espectador
const BURST = [8, 60000];      // y como mucho 8 por minuto
// Los mensajes NO caducan ni se reinician con cada salida: se quedan en el canal hasta que su dueño los limpia.
// Único tope (para que nadie llene la base): por canal, 3000 del chat del ciclista y 2000 de la charla entre
// espectadores; al pasarse se van los más antiguos de ESE chat (la charla nunca desplaza los mensajes del ciclista).
const CAP = { r: 3000, v: 2000 };
const KINDS = { r: "('m','s','c')", v: "('M','S')" };
const RECENT = 60;             // de cada chat, los que recibe quien entra al directo
const STICKER = /^[a-z0-9-]{1,24}$/;

export const cleanName = (raw) => {
  const s = String(raw || '');
  return /https?:|www\.|\.(com|es|net|org)\b|@/i.test(s) ? '' : s.replace(/[^\p{L}\p{N} .'_-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16);
};
// Texto libre: sin enlaces (ni nada que lo parezca), sin caracteres de control, espacios juntos
const cleanText = (raw) => {
  const s = String(raw || '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (/https?:|www\.|:\/\/|\b[\w-]+\.(com|es|net|org|io|ly|me|xyz|ru|cn|info|biz|app|link|top)\b/i.test(s)) return '';
  return s;
};

export class ChatBook {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS chat (i INTEGER PRIMARY KEY AUTOINCREMENT, ch TEXT NOT NULL, ss INTEGER NOT NULL, ts INTEGER NOT NULL, nm TEXT NOT NULL, kind TEXT NOT NULL, v TEXT NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS chat_ch ON chat (ch, ss, i)');
    this.offCache = new Map(); // canal -> chat apagado
  }
  // Dos salas por directo: la del ciclista (kind en minúscula: le llega al móvil y al reloj) y la charla entre
  // espectadores (kind en MAYÚSCULA, sale con g:1: no le avisa). Las dos se guardan.
  row(r) { const k = r.kind.toLowerCase(); return { i: r.i, ts: r.ts, name: r.nm, ...(k === 'm' ? { text: r.v } : k === 's' ? { st: r.v } : { k: +r.v || 0 }), ...(r.kind !== k ? { g: 1 } : {}) }; }

  async isOff(ch) {
    if (!this.offCache.has(ch)) this.offCache.set(ch, !!(await this.ctx.storage.get('co:' + ch)));
    return this.offCache.get(ch);
  }
  // Límite por espectador (va en los datos de su conexión). Devuelve los datos nuevos, o null si va demasiado rápido.
  pace(a, now) {
    if (now - (a.chatAt || 0) < GAP_MS) return null;
    const w = now - (a.chatW || 0) > BURST[1] ? [now, 0] : [a.chatW, a.chatN || 0];
    if (w[1] >= BURST[0]) return null;
    return { ...a, chatAt: now, chatW: w[0], chatN: w[1] + 1 };
  }
  // Guarda un mensaje de la salida «ss» (hora de inicio) del canal. kind: 'm' texto · 's' sticker · 'c' ánimo rápido
  add(ch, ss, name, kind, v, now = Date.now()) {
    const r = this.sql.exec('INSERT INTO chat (ch, ss, ts, nm, kind, v) VALUES (?, ?, ?, ?, ?, ?) RETURNING i', ch, ss, now, name || 'Anónimo', kind, String(v)).one();
    if (r.i % 50 === 0) { // tope por canal y chat, de vez en cuando
      for (const g of ['r', 'v']) this.sql.exec(`DELETE FROM chat WHERE ch=? AND kind IN ${KINDS[g]} AND i <= (SELECT i FROM chat WHERE ch=? AND kind IN ${KINDS[g]} ORDER BY i DESC LIMIT 1 OFFSET ?)`, ch, ch, CAP[g]);
    }
    return this.row({ i: r.i, ts: now, nm: name || 'Anónimo', kind, v: String(v) });
  }
  // Lo que manda un espectador: {t:'chat', name, text} o {t:'chat', name, st}. Devuelve el mensaje listo para repartir.
  parse(m) {
    const g = m.to === 'v'; // 'v' = charla entre espectadores; si no, es para el ciclista
    if (typeof m.st === 'string' && STICKER.test(m.st)) return [g ? 'S' : 's', m.st];
    const text = cleanText(m.text);
    return text ? [g ? 'M' : 'm', text] : null;
  }
  // Lo último de cada chat del canal (también de salidas anteriores: se queda hasta que el dueño limpia)
  recent(ch) {
    const q = (g) => this.sql.exec(`SELECT i, ts, nm, kind, v FROM chat WHERE ch=? AND kind IN ${KINDS[g]} ORDER BY i DESC LIMIT ?`, ch, RECENT).toArray();
    return [...q('r'), ...q('v')].sort((a, b) => a.i - b.i).map((r) => this.row(r));
  }

  // ---------- el dueño del canal: leer, borrar, apagar (/live/chat/<canal>/<clave>) ----------
  async owner(req, url, keyOk) {
    const H = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Cache-Control': 'no-store' };
    const out = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: H });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: H });
    const [, , , ch, key] = url.pathname.split('/');
    if (!/^[\w-]{8,40}$/.test(ch || '') || !(await keyOk(ch, key || ''))) return out({ error: 'Enlace no válido' }, 403);
    let changed = null;
    if (req.method === 'POST') {
      let q; try { q = await req.json(); } catch { return out({ error: 'JSON no válido' }, 400); }
      if (Number.isInteger(q.del)) { this.sql.exec('DELETE FROM chat WHERE ch=? AND i=?', ch, q.del); changed = { del: q.del }; }
      if (Number.isFinite(+q.clear) && q.clear != null) { this.sql.exec('DELETE FROM chat WHERE ch=? AND ss=?', ch, +q.clear); changed = { clear: +q.clear }; }
      if (q.all === true) { this.sql.exec('DELETE FROM chat WHERE ch=?', ch); changed = { all: 1 }; }
      if (typeof q.off === 'boolean') {
        if (q.off) await this.ctx.storage.put('co:' + ch, 1); else await this.ctx.storage.delete('co:' + ch);
        this.offCache.set(ch, q.off); changed = { ...(changed || {}), off: q.off };
      }
    }
    const rows = this.sql.exec('SELECT i, ss, ts, nm, kind, v FROM chat WHERE ch=? ORDER BY ss DESC, i', ch).toArray();
    const by = new Map();
    for (const r of rows) { if (!by.has(r.ss)) by.set(r.ss, []); by.get(r.ss).push(this.row(r)); }
    return { res: out({ ok: true, off: await this.isOff(ch), sessions: [...by].map(([start, items]) => ({ start, items })) }), ch, changed };
  }
}
