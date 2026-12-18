// Edificios del Catastro compartidos entre todos los usuarios de TENAX (caché en R2).
// GET /catastro/<p|b>/<tx>/<ty>/<c>[/<q>]
//   p = partes de edificio (planta y plantas), b = edificio (uso y año)
//   tx/ty: tesela de nivel 14; c: trozo de ~500 m dentro de ella (4x4, c = fila*4 + columna); q: cuarto del trozo (0-3)
//   Es la misma rejilla que usa la app (js/cartoon.js, _catChunks) y tools/catastro_wfs.py.
// Si la zona ya está en R2 se devuelve tal cual; si no, se pide al servicio WFS INSPIRE del Catastro, se guarda y
// se devuelve. Así cada zona se pide al Catastro una sola vez para todos (y no nos corta con 403 por exceso).
// Se guarda la respuesta del Catastro sin tocar, solo comprimida (gzip): la app la convierte a su formato. Así el
// Worker apenas gasta tiempo de cálculo (plan gratuito: 10 ms por petición).
// Vinculación R2 «CATASTRO» (bucket privado «tenax-catastro», ver wrangler.toml). Sin ella, solo reenvía.
// Tope: con 8 GB guardados deja de guardar (sigue reenviando). El total se lleva en el objeto _stats.json.

const Z = 14, SUB = 4, CAP = 8e9;
const x2lon = (x) => (x / 2 ** Z) * 360 - 180;
const y2lat = (y) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** Z))) * 180) / Math.PI;
const inES = (la0, lo0, la1, lo1) => (la1 > 35.9 && la0 < 43.9 && lo1 > -9.4 && lo0 < 4.4) || (la1 > 27.5 && la0 < 29.5 && lo1 > -18.3 && lo0 < -13.3);

export async function handleCatastro(req, env, ctx, path, cors) {
  const err = (msg, status) => new Response(JSON.stringify({ error: msg }), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  if (path === '/catastro/stats') { // cuánto hay guardado (para vigilar el tope)
    const so = env.CATASTRO ? await env.CATASTRO.get('_stats.json') : null;
    return new Response(JSON.stringify({ r2: !!env.CATASTRO, cap: CAP, ...(so ? await so.json() : { bytes: 0, n: 0 }) }), { headers: { ...cors, 'Content-Type': 'application/json' } });
  }
  const m = path.match(/^\/catastro\/(p|b)\/(\d{1,5})\/(\d{1,5})\/(\d{1,2})(?:\/([0-3]))?$/);
  if (!m || req.method !== 'GET') return err('Zona no válida', 404);
  const kind = m[1], tx = +m[2], ty = +m[3], c = +m[4], q = m[5] == null ? null : +m[5];
  if (tx >= 2 ** Z || ty >= 2 ** Z || c >= SUB * SUB) return err('Zona no válida', 404);
  const cx = c % SUB, cy = Math.floor(c / SUB);
  let la0 = y2lat(ty + (cy + 1) / SUB), la1 = y2lat(ty + cy / SUB), lo0 = x2lon(tx + cx / SUB), lo1 = x2lon(tx + (cx + 1) / SUB);
  if (q != null) { // cuartos en el mismo orden que la app: [0,0], [0,1], [1,0], [1,1] = [latitud, longitud]
    const a = q >> 1, b = q & 1, dla = (la1 - la0) / 2, dlo = (lo1 - lo0) / 2;
    la0 += dla * a; la1 = la0 + dla; lo0 += dlo * b; lo1 = lo0 + dlo;
  }
  if (!inES(la0, lo0, la1, lo1)) return err('Fuera de España', 404);

  const key = `v1/${kind}/${tx}/${ty}/${c}${q == null ? '' : '/' + q}.xml.gz`;
  const head = { ...cors, 'Content-Type': 'application/xml; charset=ISO-8859-1', 'Cache-Control': 'public, max-age=2592000' };
  const R2 = env.CATASTRO;
  if (R2) {
    const o = await R2.get(key);
    if (o) return new Response(o.body, { headers: { ...head, 'Content-Encoding': 'gzip', 'X-Tenax-Cache': 'r2' }, encodeBody: 'manual' });
  }

  const u = 'https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx?service=WFS&version=2.0.0&request=GetFeature&typeNames=' + (kind === 'b' ? 'BU:Building' : 'BU:BuildingPart') +
    '&srsName=EPSG::4326&bbox=' + [la0, lo0, la1, lo1].map((v) => v.toFixed(6)).join(',') + ',urn:ogc:def:crs:EPSG::4326';
  let res;
  try {
    res = await fetch(u, { headers: { 'User-Agent': 'TENAX-Indoor (+https://blackbirdgamer.github.io/tenax-indoor/)' }, signal: AbortSignal.timeout(28000) });
  } catch (e) { return err('El Catastro no responde', 504); }
  // si el Catastro nos frena, la app espera (mismo código que le daría el Catastro a ella)
  if (res.status === 403 || res.status === 429 || res.status === 503) return err('El Catastro pide esperar', 429);
  if (!res.ok) return err('Catastro: HTTP ' + res.status, 502);
  // bytes tal cual: el Catastro responde en ISO-8859-1 y así la cabecera <?xml encoding?> sigue siendo verdad
  const buf = await res.arrayBuffer();
  if (new TextDecoder('latin1').decode(buf.slice(0, 2048)).indexOf('FeatureCollection') < 0) return err('Respuesta del Catastro sin edificios', 502);
  if (!R2) return new Response(buf, { headers: { ...head, 'X-Tenax-Cache': 'catastro' } });

  const gz = await new Response(new Blob([buf]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  ctx.waitUntil((async () => {
    try {
      const so = await R2.get('_stats.json');
      const st = so ? await so.json() : { bytes: 0, n: 0 };
      if (st.bytes > CAP) return; // lleno: solo se reenvía
      await R2.put(key, gz, { httpMetadata: { contentType: 'application/xml', contentEncoding: 'gzip' } });
      // el recuento se apunta 1 de cada 16 veces (multiplicado por 16) para no gastar el doble de escrituras de R2:
      // es aproximado, pero basta para el tope
      if (Math.random() < 1 / 16) {
        st.bytes += gz.byteLength * 16; st.n += 16; st.t = Date.now();
        await R2.put('_stats.json', JSON.stringify(st));
      }
    } catch (e) { /* si no se pudo guardar, la próxima vez se vuelve a pedir */ }
  })());
  return new Response(gz, { headers: { ...head, 'Content-Encoding': 'gzip', 'X-Tenax-Cache': 'catastro' }, encodeBody: 'manual' });
}
