// TENAX Live · avisos en el móvil (Web Push). Cada mensaje, sticker o ánimo del chat de un directo se manda como
// notificación al móvil del ciclista, aunque tenga la app cerrada y el móvil bloqueado; el reloj (Garmin, Apple
// Watch…) repite las notificaciones del móvil, así que le salta en la muñeca al momento.
// Sin servicios de pago ni claves que configurar: la pareja de claves VAPID se crea sola la primera vez y la privada
// no sale nunca de la sala. El envío sigue los estándares RFC 8291 (cifrado aes128gcm) y RFC 8292 (VAPID).
// El texto viaja en formato «declarativo» (web_push 8030): en iPhone (iOS 18.4+) se enseña aunque falle el
// service worker; en el resto lo enseña sw.js de la app.

const APP_URL = 'https://blackbirdgamer.github.io/tenax-indoor/';
const GAP = 6000;        // ráfagas: como mucho un aviso cada 6 s; lo que llegue entre medias sale junto en el siguiente
const MAX_SUBS = 5;      // aparatos con avisos por canal
// Solo se envía a los servicios de notificaciones de los navegadores (Apple, Google, Mozilla, Microsoft)
const PUSH_HOST = /(^|\.)push\.apple\.com$|^fcm\.googleapis\.com$|^jmt\d+\.google\.com$|(^|\.)push\.services\.mozilla\.com$|(^|\.)notify\.windows\.com$/;
const CHEERS = ['¡Ánimo!', '¡Suerte!', '¡Ya lo tienes!', '¡Qué animal!', '¡Increíble!', '¡Tiempazo!', '¡Vas bien!', '¡Vamos!', '¡A tope!', '¡Disfruta!'];
const TX = { 'tx-vamos': '¡VAMOS!', 'tx-a-tope': '¡A TOPE!', 'tx-dale-gas': '¡DALE GAS!', 'tx-maquina': '¡MÁQUINA!', 'tx-ya-es-tuyo': '¡YA ES TUYO!', 'tx-animo': '¡ÁNIMO!' };
const STK = {"fuerza": "💪", "aplauso": "👏", "manos-arriba": "🙌", "bien": "👍", "te-quiero": "🤟", "puno": "👊", "puno-alto": "✊", "gracias": "🙏", "trato": "🤝", "corazon-manos": "🫶", "sonrisa": "😀", "risa": "😂", "carcajada": "🤣", "enamorado": "😍", "alucinado": "🤩", "gafas": "😎", "fiesta": "🥳", "sorpresa": "😮", "grito": "😱", "calor": "🥵", "frio": "🥶", "lloro": "😭", "sudor": "😅", "cabeza-explota": "🤯", "dormido": "😴", "babas": "🤤", "loco": "🤪", "pensando": "🤔", "saludo": "🫡", "ojitos": "🥺", "diablillo": "😈", "corazon": "❤", "corazon-verde": "💚", "corazon-naranja": "🧡", "fuego": "🔥", "estrella": "⭐", "estrella-brillo": "🌟", "rayo": "⚡", "explosion": "💥", "cien": "💯", "brillos": "✨", "ciclista": "🚴", "ciclista-monte": "🚵", "bici": "🚲", "meta": "🏁", "copa": "🏆", "oro": "🥇", "medalla": "🏅", "cohete": "🚀", "diana": "🎯", "crono": "⏱", "corona": "👑", "confeti": "🎉", "megafono": "📣", "tortuga": "🐢", "conejo": "🐇", "caracol": "🐌", "unicornio": "🦄", "leon": "🦁", "toro": "🐂", "cabra": "🐐", "perezoso": "🦥", "montana": "⛰", "lluvia": "🌧", "sol": "☀", "viento": "💨", "ventolera": "🌬", "arcoiris": "🌈", "platano": "🍌", "cerveza": "🍺", "cafe": "☕", "pizza": "🍕", "refresco": "🥤", "chocolate": "🍫"};

const enc = new TextEncoder();
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const hkdf = async (ikm, salt, info, bytes) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bytes * 8));

// Texto del aviso tal como se leerá en el móvil y en el reloj (los stickers, como emoji y palabra)
export function chatText(kind, v) {
  if (kind === 'm') return String(v).slice(0, 140);
  if (kind === 'c') return '💪 ' + (CHEERS[+v] || CHEERS[0]);
  if (TX[v]) return TX[v];
  return (STK[v] ? STK[v] + ' ' : '') + String(v).replace(/-/g, ' ');
}

// Cifra el mensaje para un aparato (RFC 8291). p256dh y auth son los de su suscripción.
export async function encrypt(p256dh, auth, text) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  if (ua.length !== 65 || ua[0] !== 4 || secret.length < 16) throw new Error('suscripción no válida');
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(shared, secret, cat(enc.encode('WebPush: info\0'), ua, as), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2])))); // 2 = último bloque
  return cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([as.length]), as, body); // cabecera: sal, tamaño de bloque 4096, clave efímera
}

export class Avisos {
  constructor(ctx, fetcher) {
    this.ctx = ctx;
    this.fetch = fetcher || ((...a) => fetch(...a));
    this.q = new Map();   // canal -> { last, items, timer } (ráfagas)
    this.jwt = new Map(); // servicio -> { t, exp } (la firma vale un rato)
    this.keys = null;
  }
  // Pareja de claves de la sala (se crea sola la primera vez)
  async vapid() {
    if (this.keys) return this.keys;
    let v = await this.ctx.storage.get('vapid');
    if (!v) {
      const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
      v = { jwk: await crypto.subtle.exportKey('jwk', k.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)) };
      await this.ctx.storage.put('vapid', v);
    }
    this.keys = { pub: v.pub, key: await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
    return this.keys;
  }
  async auth(origin) {
    const now = Math.floor(Date.now() / 1000), had = this.jwt.get(origin);
    const { pub, key } = await this.vapid();
    if (had && had.exp - now > 3600) return `vapid t=${had.t}, k=${pub}`;
    const exp = now + 6 * 3600;
    const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))), claims = b64u(enc.encode(JSON.stringify({ aud: origin, exp, sub: APP_URL })));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims));
    const t = `${head}.${claims}.${b64u(sig)}`;
    this.jwt.set(origin, { t, exp });
    return `vapid t=${t}, k=${pub}`;
  }
  subs(ch) { return this.ctx.storage.get('ns:' + ch).then((v) => v || []); }

  // Manda un aviso a todos los aparatos del canal. Devuelve el resultado de cada uno; las suscripciones caducadas se borran.
  async sendAll(ch, title, body) {
    const subs = await this.subs(ch);
    if (!subs.length) return [];
    const payload = JSON.stringify({ web_push: 8030, notification: { title: String(title).slice(0, 60), body: String(body).slice(0, 400), navigate: APP_URL + '?go=live', lang: 'es' } });
    const out = [], dead = [];
    await Promise.all(subs.map(async (s) => {
      try {
        const u = new URL(s.e);
        const r = await this.fetch(s.e, { method: 'POST', headers: { Authorization: await this.auth(u.origin), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '900', Urgency: 'high' }, body: await encrypt(s.p, s.a, payload) });
        let why = ''; // si el servicio lo rechaza, su motivo (para poder diagnosticar)
        try { if (r.status >= 300) why = (await r.text()).replace(/\s+/g, ' ').slice(0, 90); else await r.body?.cancel(); } catch { /* nada */ }
        out.push({ host: u.hostname, status: r.status, ...(why ? { why } : {}) });
        if (r.status === 404 || r.status === 410) dead.push(s.e);
      } catch (e) { out.push({ host: '?', status: 0, error: String(e.message || e).slice(0, 80) }); }
    }));
    if (dead.length) { const left = (await this.subs(ch)).filter((s) => !dead.includes(s.e)); if (left.length) await this.ctx.storage.put('ns:' + ch, left); else await this.ctx.storage.delete('ns:' + ch); }
    return out;
  }
  // Un mensaje nuevo del chat. Si acaban de salir avisos, espera y los junta (el reloj no vibra sin parar).
  async notify(ch, name, kind, v) {
    if (!(await this.subs(ch)).length) return;
    const s = this.q.get(ch) || { last: 0, items: [], timer: null };
    this.q.set(ch, s);
    s.items.push([name || 'Anónimo', chatText(kind, v)]);
    if (s.items.length > 30) s.items.shift();
    const wait = s.last + GAP - Date.now();
    if (wait <= 0) return this.flush(ch);
    if (!s.timer) s.timer = setTimeout(() => { this.flush(ch).catch(() => {}); }, wait);
  }
  async flush(ch) {
    const s = this.q.get(ch);
    if (!s) return;
    clearTimeout(s.timer); s.timer = null;
    const items = s.items.splice(0);
    if (!items.length) return;
    s.last = Date.now();
    if (items.length === 1) return this.sendAll(ch, items[0][0], items[0][1]);
    return this.sendAll(ch, `${items.length} mensajes nuevos`, items.slice(-5).map(([n, t]) => `${n}: ${t}`).join('\n'));
  }

  // /live/notify/key (pública) · /live/notify/<canal>/<clave>: GET estado · POST { sub } alta · { unsub } baja · { test } prueba
  async handle(req, url, keyOk) {
    const H = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Cache-Control': 'no-store' };
    const res = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: H });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: H });
    const [, , , ch, key] = url.pathname.split('/');
    if (ch === 'key' && !key) return res({ ok: true, key: (await this.vapid()).pub });
    if (!/^[\w-]{8,40}$/.test(ch || '') || !(await keyOk(ch, key || ''))) return res({ error: 'Clave del canal no válida' }, 403);
    let subs = await this.subs(ch);
    if (req.method === 'POST') {
      let m; try { m = await req.json(); } catch { return res({ error: 'Datos no válidos' }, 400); }
      if (m.sub) {
        const e = String(m.sub.endpoint || ''), p = String(m.sub.keys?.p256dh || ''), a = String(m.sub.keys?.auth || '');
        let host = ''; try { const u = new URL(e); if (u.protocol === 'https:' && !u.port && !u.username) host = u.hostname; } catch { /* no es una dirección */ }
        if (!host || !PUSH_HOST.test(host) || e.length > 600 || !/^[\w-]{80,100}$/.test(p) || !/^[\w-]{16,40}$/.test(a)) return res({ error: 'Este navegador no da una suscripción de avisos válida' }, 400);
        subs = [...subs.filter((s) => s.e !== e), { e, p, a, t: Date.now() }].slice(-MAX_SUBS);
        await this.ctx.storage.put('ns:' + ch, subs);
      } else if (m.unsub) {
        subs = subs.filter((s) => s.e !== String(m.unsub));
        if (subs.length) await this.ctx.storage.put('ns:' + ch, subs); else await this.ctx.storage.delete('ns:' + ch);
      } else if (m.test) {
        if (!subs.length) return res({ error: 'No hay ningún aparato con avisos activados en este canal' }, 409);
        const sent = await this.sendAll(ch, 'TENAX Live', '✅ Los avisos funcionan. Así te llegará cada mensaje del directo.');
        return res({ ok: sent.some((x) => x.status >= 200 && x.status < 300), n: (await this.subs(ch)).length, sent });
      }
    }
    return res({ ok: true, n: subs.length, key: (await this.vapid()).pub });
  }
}
