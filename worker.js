/* ---------------------------------------------------------------------------
   worker.js — Cloudflare Worker «gasolineras-sp95»
   Precios del sin plomo 95 para la app https://yowahesp.github.io/gasolineras-sp95/

     GET /?lat=40.4168&lon=-3.7038   -> las más baratas por radio
     GET /geo?q=Cuenca               -> coordenadas de una localidad (Nominatim)

   Fuentes oficiales, por orden: Geoportal de Gasolineras y API REST del
   Ministerio. Si ninguna responde devuelve un error 502 con el motivo.
--------------------------------------------------------------------------- */

const GEOPORTAL = 'https://geoportalgasolineras.es/geoportal/rest/busquedaEstaciones';
const REST = 'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes';
const OSRM = 'https://router.project-osrm.org/table/v1/driving/';
const TTL = 1200;                          // 20 min de caché por provincia
const RADIOS = [2, 5, 10, 20, 40, 60];
const POR_RADIO = 10, MAX_RUTA = 45;
const AGENTE = 'gasolineras-sp95/2.0 (+https://github.com/YowahEsp/gasolineras-sp95)';

/* Centroides provinciales (código INE, lat, lon): solo deciden qué provincias se piden. */
const PROV = [
  ['01',42.85,-2.75],['02',38.83,-1.95],['03',38.50,-0.60],['04',37.20,-2.35],
  ['05',40.55,-5.00],['06',38.70,-6.30],['07',39.60, 2.90],['08',41.70, 1.95],
  ['09',42.35,-3.55],['10',39.75,-6.20],['11',36.60,-5.75],['12',40.20,-0.20],
  ['13',38.90,-3.90],['14',37.95,-4.75],['15',43.15,-8.45],['16',39.95,-2.10],
  ['17',42.15, 2.60],['18',37.30,-3.20],['19',40.85,-2.55],['20',43.15,-2.20],
  ['21',37.65,-6.75],['22',42.25,-0.20],['23',38.00,-3.40],['24',42.60,-5.85],
  ['25',42.00, 1.00],['26',42.30,-2.45],['27',42.95,-7.40],['28',40.45,-3.70],
  ['29',36.80,-4.70],['30',38.05,-1.50],['31',42.70,-1.65],['32',42.20,-7.55],
  ['33',43.30,-6.05],['34',42.30,-4.55],['35',28.50,-14.60],['36',42.40,-8.55],
  ['37',40.80,-6.05],['38',28.40,-16.90],['39',43.20,-4.00],['40',41.15,-4.00],
  ['41',37.55,-5.80],['42',41.75,-2.50],['43',41.10, 0.80],['44',40.65,-0.85],
  ['45',39.85,-4.30],['46',39.45,-0.80],['47',41.65,-4.75],['48',43.20,-2.85],
  ['49',41.70,-6.00],['50',41.60,-0.90],['51',35.89,-5.32],['52',35.29,-2.94]
];

/* Estaciones con SP95 por provincia (01 a 52) en el censo oficial del 21/12/2026.
   El Geoportal devuelve a veces listas incompletas sin avisar: esto las delata. */
const CENSO = [
  67, 144, 474, 221, 72, 245, 213, 772, 134, 146, 289, 189, 194,
  207, 284, 108, 261, 283, 88, 131, 136, 112, 204, 159, 164, 82,
  128, 858, 310, 439, 222, 90, 225, 65, 258, 226, 106, 243, 163,
  76, 436, 42, 214, 65, 239, 622, 145, 128, 83, 217, 10, 12
];
const minimo = id => { const n = CENSO[+id - 1]; return Math.min(n - 2, Math.floor(n * 0.96)); };
const INTENTOS = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};
const responder = (datos, status = 200) =>
  new Response(JSON.stringify(datos), { status, headers: CORS });

function hav(la1, lo1, la2, lo2) {
  const g = Math.PI / 180, dLa = (la2 - la1) * g, dLo = (lo2 - lo1) * g;
  const a = Math.sin(dLa / 2) ** 2 +
            Math.cos(la1 * g) * Math.cos(la2 * g) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}
const num = s => {
  const v = parseFloat(String(s ?? '').replace(',', '.'));
  return Number.isFinite(v) ? v : null;
};
const txt = s => String(s ?? '').trim();
/* "R" = venta restringida (cooperativas, flotas): no se puede repostar. */
const restringida = v => txt(v).toUpperCase().startsWith('R');
const ahora = () => new Date().toLocaleString('es-ES', {
  timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit' }).replace(',', '');

async function pedir(url, ms, opciones = {}) {
  const r = await fetch(url, { ...opciones, signal: AbortSignal.timeout(ms),
    headers: { 'Accept': 'application/json', 'User-Agent': AGENTE, ...opciones.headers } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

/* Pide la provincia y, si faltan estaciones, repite y une las respuestas. */
async function deGeoportal(id, traza) {
  const todas = new Map();
  let fallo = null;
  for (let i = 0; i < INTENTOS && todas.size < minimo(id); i++) {
    try {
      const j = await pedir(GEOPORTAL, 10000, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ tipoEstacion: 'EESS', idProvincia: id, idProducto: '1' })  // 1 = Gasolina 95 E5
      });
      const lista = j.estaciones || [];
      let utiles = 0;
      for (const x of lista) {
        const e = x.estacion || {};
        const p = num(x.precio), la = num(e.coordenadaY_dec), lo = num(e.coordenadaX_dec);
        if (!(p > 0) || la === null || lo === null) continue;
        utiles++;
        todas.set(e.id ?? la + ',' + lo, { r: restringida(e.tipoVenta),
          n: txt(e.rotulo), d: txt(e.direccion), m: txt(e.municipio) || txt(e.localidad),
          h: txt(e.horario), p, la, lo });
      }
      traza.push(utiles === lista.length ? utiles : utiles + '/' + lista.length);
    } catch (e) { fallo = e; traza.push(e.message); }
  }
  if (!todas.size) throw fallo || new Error('sin estaciones');
  const s = [...todas.values()].filter(e => !e.r).map(({ r, ...e }) => e);
  return { s, completa: todas.size >= minimo(id) };
}

async function deRest(id) {
  const j = await pedir(REST + '/EstacionesTerrestres/FiltroProvincia/' + id, 6000);
  const s = [];
  let total = 0;
  for (const e of (j.ListaEESSPrecio || [])) {
    if (num(e['Precio Gasolina 95 E5']) > 0) total++;
    if (restringida(e['Tipo Venta'])) continue;
    const p = num(e['Precio Gasolina 95 E5']);
    const la = num(e['Latitud']), lo = num(e['Longitud (WGS84)']);
    if (!(p > 0) || la === null || lo === null) continue;
    s.push({ n: txt(e['Rótulo']), d: txt(e['Dirección']), m: txt(e['Municipio']),
             h: txt(e['Horario']), p, la, lo });
  }
  if (!s.length) throw new Error('sin estaciones');
  return { s, completa: total >= minimo(id) };
}

/* Una provincia ya resumida, con caché: 20 minutos si está completa; si faltan
   estaciones, solo uno, para volver a intentarlo enseguida.                    */
async function provincia(id, ctx, avisos) {
  const cache = caches.default;
  const key = new Request('https://cache.local/prov/' + id + '/v4');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let mejor = null;
  const traza = [];
  for (const [fuente, leer] of [['geoportal', deGeoportal], ['rest', deRest]]) {
    try {
      const { s, completa } = await leer(id, traza);
      if (!mejor || s.length > mejor.s.length) mejor = { id, f: ahora(), fuente, completa, traza, s };
      if (completa) break;
      avisos.push(id + ' ' + fuente + ': faltan estaciones');
    } catch (e) { avisos.push(id + ' ' + fuente + ': ' + e.message); }
  }
  if (mejor) ctx.waitUntil(cache.put(key, new Response(JSON.stringify(mejor), {
    headers: { 'Content-Type': 'application/json',
               'Cache-Control': 'max-age=' + (mejor.completa ? TTL : 60) } })));
  return mejor;
}

/* Pone en cada estación los km y minutos por carretera. false si OSRM no responde. */
async function porCarretera(lat, lon, lista) {
  if (!lista.length) return false;
  const coords = [lon.toFixed(6) + ',' + lat.toFixed(6)]
    .concat(lista.map(e => e.lo.toFixed(6) + ',' + e.la.toFixed(6))).join(';');
  try {
    const j = await pedir(OSRM + coords +
      '?sources=0&destinations=all&annotations=distance,duration&skip_waypoints=true', 5000);
    const d = j.distances[0], t = j.durations && j.durations[0];
    let ok = 0;
    lista.forEach((e, i) => {
      if (typeof d[i + 1] !== 'number') { e.km = Infinity; return; }
      e.km = Math.round(d[i + 1] / 10) / 100;
      if (t && typeof t[i + 1] === 'number') e.min = Math.round(t[i + 1] / 60);
      ok++;
    });
    if (ok) return true;
  } catch { /* se queda con la línea recta */ }
  lista.forEach(e => { e.km = e.recta; });
  return false;
}

async function precios(lat, lon, ctx) {
  const avisos = [];
  const orden = PROV.map(p => ({ id: p[0], d: hav(lat, lon, p[1], p[2]) })).sort((a, b) => a.d - b.d);
  const prov = orden.filter(p => p.d <= orden[0].d + 130).slice(0, 4).map(p => p.id);
  const packs = (await Promise.all(prov.map(id => provincia(id, ctx, avisos)))).filter(Boolean);
  if (!packs.length) return responder({ error: 'Ninguna fuente de precios responde', avisos }, 502);

  const cerca = [];
  for (const pk of packs) for (const e of pk.s) {
    const km = Math.round(hav(lat, lon, e.la, e.lo) * 100) / 100;
    if (km <= 60) cerca.push({ ...e, km, recta: km });
  }
  const mediana = l => l.length ? l.map(e => e.p).sort((a, b) => a - b)[Math.floor(l.length / 2)] : null;
  const barato = (a, b) => a.p - b.p || a.km - b.km;

  /* Fuera los precios imposibles (errores al declararlos). */
  const mG = mediana(cerca);
  const limpio = cerca.filter(e => e.p >= mG * 0.65 && e.p <= mG * 1.6);

  const med = {}, cand = new Set();
  /* Las más próximas van siempre: son la respuesta si el radio está vacío. */
  limpio.slice().sort((a, b) => a.recta - b.recta).slice(0, 8).forEach(e => cand.add(e));
  for (const r of RADIOS) {
    const dentro = limpio.filter(e => e.recta <= r);
    med[r] = mediana(dentro);
    dentro.sort(barato).slice(0, POR_RADIO).forEach(e => cand.add(e));
  }
  const aRutar = [...cand].slice(0, MAX_RUTA);
  const ruta = await porCarretera(lat, lon, aRutar);
  const base = ruta ? aRutar : limpio;

  const buckets = {};
  for (const r of RADIOS) {
    buckets[r] = { med: med[r], top: base.filter(e => e.km <= r).sort(barato).slice(0, 5) };
  }
  const cercanas = { med: med[40] ?? med[60],
    top: base.filter(e => e.km < Infinity).sort((a, b) => a.km - b.km).slice(0, 3).sort(barato) };
  const incompletas = prov.filter(id => !packs.some(p => p.id === id && p.completa));
  const listas = Object.fromEntries(packs.map(p => [p.id, p.traza]));   // recibidas en cada intento
  return responder({ fecha: packs[0].f, fuente: packs[0].fuente, ruta, prov, incompletas, listas,
                     descartes: cerca.length - limpio.length, avisos, buckets, cercanas });
}

async function localidad(q) {
  if (!q) return responder({ error: 'Falta el parámetro q' }, 400);
  try {
    const j = await pedir('https://nominatim.openstreetmap.org/search?format=json&limit=1' +
                          '&countrycodes=es&q=' + encodeURIComponent(q), 8000);
    if (!j.length) return responder({ error: 'Sin resultados' }, 404);
    return responder({ lat: parseFloat(j[0].lat), lon: parseFloat(j[0].lon), nombre: j[0].display_name });
  } catch (e) { return responder({ error: 'El buscador no responde: ' + e.message }, 502); }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') {
      return new Response(null, { headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET, OPTIONS' } });
    }
    const u = new URL(req.url);
    if (u.pathname === '/geo') return localidad(txt(u.searchParams.get('q')));
    const lat = parseFloat(u.searchParams.get('lat')), lon = parseFloat(u.searchParams.get('lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return responder({ error: 'Faltan lat/lon' }, 400);
    return precios(lat, lon, ctx);
  }
};
