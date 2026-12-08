// Recoge noticias de los últimos días por lugar (52 provincias + 8.131 municipios de España)
// combinando la búsqueda RSS de Google News con los feeds RSS de medios de Madrid
// (scripts/sources.json). Coste: 0 €, sin claves.
//
// Recogida POR TURNOS: cada ejecución busca siempre las 52 provincias, los feeds RSS y los
// 179 municipios de Madrid, y además un lote rotativo de BATCH municipios (por defecto 600):
// primero los nunca recogidos (capitales y los nombrados en noticias de su provincia antes),
// luego los de fetchedAt más antiguo. El resultado se fusiona con el estado previo.
//
// Salida (contrato con la interfaz):
//   public/data/news/index.json  {generatedAt, days, places:{PP:{name, level:'provincia', items}}, coverage:{PP:{total, fetched}}}
//   public/data/news/PP.json     {generatedAt, places:{muniId:{name, level:'municipio', fetchedAt, items}}}
//
// Uso: npm run news            (BATCH=600 por defecto)
//      BATCH=300 npm run news
//      node scripts/fetch-news.mjs --all     (todos los municipios; solo pruebas locales largas)
//      --sample  muestra 40 titulares
// Variables: BATCH, PREV_DATA_URL (URL de data/news/ publicada, para el estado previo en CI),
//            MAX_SECONDS (tope de tiempo para el lote, 320), GAP_MS (separación mínima entre
//            peticiones a Google, 150), CONCURRENCY (4).
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { XMLParser } from 'fast-xml-parser';

const DAYS = 7;
const MAX_PER_PLACE = 100;
const MAX_REGION = 150; // provincia de Madrid: recibe además las noticias RSS sin municipio
const MIN_ITEMS = 5; // si un municipio queda por debajo, se rellena con resultados dudosos
const MAX_MEDIA_MUNI = 12; // tope de resultados 'media' de Google por municipio
const CONCURRENCY = Math.max(1, +(process.env.CONCURRENCY || 4));
const RSS_CONCURRENCY = 8;
const TIMEOUT_MS = 15000;
const ALL = process.argv.includes('--all');
const envBatch = Number.parseInt(process.env.BATCH ?? '', 10);
const BATCH = ALL ? Infinity : Number.isFinite(envBatch) && envBatch >= 0 ? envBatch : 600;
const MAX_SECONDS = ALL ? Infinity : +(process.env.MAX_SECONDS || 320);
const PREV_DATA_URL = (process.env.PREV_DATA_URL || '').trim();
const OUT_DIR = 'public/data/news';
const UA = 'Mozilla/5.0 (compatible; PulsoLocal/0.3; mapa de noticias locales)';
const { feeds: FEEDS } = JSON.parse(readFileSync('scripts/sources.json', 'utf8'));
const parser = new XMLParser({ ignoreAttributes: false, processEntities: true, htmlEntities: true });
const t0 = Date.now();
const cutoff = t0 - DAYS * 86400e3;
const cutoffIso = new Date(cutoff).toISOString();
// "Getafe Central -", "Comunidad de Madrid |", "Soy de Madrid | NOTICIAS | INFORMATIVO" -> nombre limpio
const cleanSource = (s) => String(s ?? '').split(/\s+[|·]\s+/)[0].replace(/^[\s\-–—|·:/,.]+|[\s\-–—|·:/,.]+$/g, '').replace(/\s+/g, ' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Texto "plano" sin acentos ni signos, conservando mayúsculas (mismas posiciones que flat)
const flatCase = (s) => ' ' + String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, ' ').trim() + ' ';
const flat = (s) => flatCase(s).toLowerCase();
const titleKey = (t) => norm(t).replace(/[^a-z0-9]/g, '').slice(0, 70);
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', ndash: '–', mdash: '—' };
const decode = (s) => String(s ?? '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
const text = (v) => (v && typeof v === 'object' ? v['#text'] ?? '' : v ?? '');
const stripHtml = (s) => decode(decode(String(s)).replace(/<[^>]*>/g, ' ')).replace(/The post .* appeared first on .*$/s, '').replace(/La entrada .* se publicó primero en .*$/s, '').replace(/\s+/g, ' ').trim();

// ---------- Lugares ----------
// Correcciones de consulta (sin tocar places.json, que genera build-geo)
const QUERY_FIX = {
  '01059': '("Vitoria" OR "Gasteiz")',
  '48046': '("Gernika" OR "Guernica")',
  '46250': '("València" OR "Valencia") (ayuntamiento OR ciudad OR alcalde OR alcaldesa)',
  '12040': '("Castelló de la Plana" OR "Castellón de la Plana" OR "Castellón") (ayuntamiento OR ciudad OR alcalde OR alcaldesa)',
  '07040': '("Palma de Mallorca" OR "Palma") (Mallorca OR Baleares OR Cort)',
  '48': '("Bizkaia" OR "Vizcaya")',
  '20': '("Gipuzkoa" OR "Guipúzcoa")',
  '07': '("Illes Balears" OR "Baleares")',
};
function fixQuery(p) {
  let q = QUERY_FIX[p.id] ?? p.query;
  q = q.replace(/"([^"()]*?)\s*\([^)]*\)"/g, '"$1"'); // "Noáin (Valle de Elorz)" -> "Noáin"
  if (/ OR /.test(q) && !q.startsWith('(')) q = `(${q})`; // "Araba" OR "Álava" -> ( ... ) antes de when:
  return q;
}
const places = JSON.parse(readFileSync('scripts/places.json', 'utf8')).map((p) => ({ ...p, prov: p.prov ?? p.id, query: fixQuery(p) }));
const provinces = places.filter((p) => p.level === 'provincia');
const munis = places.filter((p) => p.level === 'municipio');
const muniById = new Map(munis.map((p) => [p.id, p]));
const munisByProv = new Map(provinces.map((p) => [p.id, []]));
for (const m of munis) munisByProv.get(m.prov)?.push(m);
const CAPITAL_ID = munis.find((p) => p.prov === '28' && p.name === 'Madrid')?.id;

// Capitales de provincia (prioridad en el turno)
const CAPITAL_EXCEPT = { '07': '07040', '39': '39075', '48': '48020', '31': '31201', '26': '26089', '33': '33044', '20': '20069', '01': '01059', '35': '35016', '12': '12040', '46': '46250' };
const CAPITALS = new Set(provinces.map((pr) => CAPITAL_EXCEPT[pr.id] ?? munisByProv.get(pr.id).find((m) => m.name === pr.name || m.name.split('/').some((n) => pr.name.split('/').includes(n)))?.id).filter(Boolean));

// Otros nombres con los que aparecen los lugares en los titulares
const ALIASES = {
  'Rivas-Vaciamadrid': ['Rivas'], 'Las Rozas de Madrid': ['Las Rozas'], 'San Sebastián de los Reyes': ['Sanse'],
  'Torrejón de Ardoz': ['Torrejón'], 'Pozuelo de Alarcón': ['Pozuelo'], 'Collado Villalba': ['Villalba'],
  'Boadilla del Monte': ['Boadilla'], 'Arganda del Rey': ['Arganda'], 'Paracuellos de Jarama': ['Paracuellos'],
  'Humanes de Madrid': ['Humanes'], 'Villaviciosa de Odón': ['Villaviciosa'], 'Mejorada del Campo': ['Mejorada'],
  'Velilla de San Antonio': ['Velilla'], 'Morata de Tajuña': ['Morata'], 'Villarejo de Salvanés': ['Villarejo'],
  'Camarma de Esteruelas': ['Camarma'], 'Daganzo de Arriba': ['Daganzo'], 'Valdeolmos-Alalpardo': ['Valdeolmos', 'Alalpardo'],
  'Horcajo de la Sierra-Aoslos': ['Horcajo de la Sierra', 'Aoslos'], 'Gargantilla del Lozoya y Pinilla de Buitrago': ['Gargantilla del Lozoya'],
  'Lozoyuela-Navas-Sieteiglesias': ['Lozoyuela', 'Sieteiglesias'], 'Navarredonda y San Mamés': ['Navarredonda'],
  'Piñuécar-Gandullas': ['Piñuécar', 'Gandullas'], 'Fuente el Saz de Jarama': ['Fuente el Saz'], 'El Boalo': ['Cerceda', 'Mataelpino'],
  'Alcobendas': ['La Moraleja'], 'San Agustín del Guadalix': ['San Agustín de Guadalix'],
  'Alcalá de Henares': ['complutense de alcala'], 'San Lorenzo de El Escorial': ['San Lorenzo del Escorial'],
  'Talamanca de Jarama': ['Talamanca'],
  // Resto de España
  'Vitoria-Gasteiz': ['Vitoria', 'Gasteiz'], 'Gernika-Lumo': ['Gernika', 'Guernica'], 'Palma': ['Palma de Mallorca'],
  'Castelló de la Plana': ['Castellón de la Plana', 'Castellón'], 'València': ['Valencia'], 'A Coruña': ['La Coruña'],
  'Ourense': ['Orense'], 'Lleida': ['Lérida'], 'Girona': ['Gerona'], 'Las Palmas de Gran Canaria': ['Las Palmas'],
};
const PROV_ALIASES = { '48': ['Vizcaya'], '20': ['Guipúzcoa'], '07': ['Baleares'], '15': ['La Coruña'], '32': ['Orense'], '25': ['Lérida'], '17': ['Gerona'] };
const namesOf = (p) => [...new Set([p.name, ...p.name.split('/'), ...(ALIASES[p.name] || [])]
  .map((n) => n.replace(/\s*\([^)]*\)/g, '').trim()).filter(Boolean))];

// Madrid: nombres que también son apellidos, árboles, ríos...: exigen contexto ("en Pinto", "de Meco"...)
const AMBIGUOUS = new Set(['Pinto', 'Meco', 'El Álamo', 'Batres', 'Corpa', 'Lozoya', 'Patones', 'Los Molinos', 'El Molar', 'Parla', 'Ambite', 'Estremera', 'Chinchón', 'La Cabrera', 'Somosierra', 'Tielmes', 'Sanse', 'Villalba', 'Villarejo', 'Velilla', 'Mejorada', 'Talamanca', 'Morata', 'Humanes', 'Rivas', 'Cerceda']);
// Resto de España: nombres de una palabra que son apellidos o palabras corrientes: exigen contexto
// ("en Lorca", "de Carmona"), igual que los de 4 letras o menos
const STRICT = new Set(['vera', 'mora', 'rota', 'toro', 'moral', 'arenas', 'lucena', 'prado', 'castro', 'cabrera', 'herrera', 'salas', 'rivera', 'ribera', 'navas', 'nava', 'alba', 'luna', 'torres', 'medina', 'carmona', 'osuna', 'ronda', 'lepe', 'coca', 'linares', 'andujar', 'martos', 'baena', 'cabra', 'montoro', 'benavente', 'villena', 'lorca', 'moncada', 'requena', 'oliva', 'silla', 'sueca', 'mula', 'aguilas', 'felix', 'rioja', 'oria', 'fines', 'coin', 'teba', 'aranda', 'olivares', 'cortes', 'cardona', 'campos', 'pedrosa', 'aguilar', 'quintana', 'grado', 'muros', 'escalante', 'castillo', 'villa', 'puente', 'mata', 'cuevas', 'pozo', 'fuentes', 'molinos', 'valle', 'sierra', 'campo', 'rosal', 'marina', 'rosas', 'leiva', 'teresa', 'santa', 'pilas', 'gata', 'onda', 'salt', 'roses', 'valls', 'mieres', 'haro', 'peralta', 'corella', 'tolosa', 'tona', 'pina', 'borja', 'aliaga', 'mallen', 'escalona', 'manzanares', 'guadiana', 'consell', 'ebro', 'tajo', 'jucar', 'segura', 'duero', 'genil', 'pisuerga', 'llobregat', 'banos', 'parada', 'villar', 'ventas', 'vega', 'guardia']);
const CTX_WORDS = new Set(['en', 'de', 'a', 'desde', 'hacia', 'por', 'para', 'y', 'e', 'entre', 'vecinos', 'ayuntamiento', 'alcalde', 'alcaldesa', 'municipio', 'localidad', 'pueblo', 'concello', 'ajuntament']);
// Palabras con mayúscula que pueden ir justo antes del nombre de un pueblo sin que sea un apellido
const FUNC_WORDS = new Set([...CTX_WORDS, 'el', 'la', 'los', 'las', 'con', 'sin', 'sobre', 'tras', 'ante', 'segun', 'o', 'u', 'diputacion', 'comarca', 'provincia', 'ciudad', 'villa', 'hospital', 'policia', 'guardia', 'instituto', 'colegio', 'centro', 'plaza', 'calle', 'barrio', 'feria', 'fiestas', 'fiesta', 'carnaval', 'semana', 'festival', 'puerto', 'playa', 'estacion', 'aeropuerto', 'universidad', 'museo', 'teatro', 'club', 'cd', 'cf', 'ud', 'sd', 'ad', 'fc', 'rc', 'cb', 'cp', 'real', 'sporting', 'atletico', 'racing', 'deportivo', 'balonmano', 'basket', 'pp', 'psoe', 'vox', 'iu', 'sumar', 'podemos', 'bng', 'pnv', 'erc', 'junts', 'cs', 'compromis', 'bildu', 'cup', 'cc', 'psc', 'pspv', 'psdeg', 'upn', 'prc', 'foro', 'teruel', 'existe', 'ayto', 'mancomunidad', 'consistorio', 'alcaldia', 'cabildo', 'junta', 'gobierno', 'mercado', 'parque', 'castillo', 'catedral', 'iglesia', 'ermita', 'romeria', 'virgen', 'cristo', 'semana', 'noche', 'navidad', 'belen', 'vecinas', 'vecino', 'visita', 'visitar', 'descubre', 'conoce', 'hoy', 'ultima', 'hora', 'directo', 'video', 'fotos', 'video:', 'nuevo', 'nueva', 'gran', 'gp', 'bomberos', 'protección', 'proteccion', 'civil', 'local']);

// Nombres planos de todos los municipios de España (para detectar "Castellar" dentro de "Castellar del Vallès")
const ALL_NAMES = new Map(); // nombre plano -> nº de municipios con ese nombre
for (const p of munis) for (const n of namesOf(p)) { const s = flat(n); ALL_NAMES.set(s, (ALL_NAMES.get(s) || 0) + 1); }
const NAMES_BY_TOKEN = new Map();
for (const s of ALL_NAMES.keys()) for (const tok of new Set(s.trim().split(' '))) {
  if (!NAMES_BY_TOKEN.has(tok)) NAMES_BY_TOKEN.set(tok, []);
  NAMES_BY_TOKEN.get(tok).push(s);
}
// Madrid capital: nunca por "Madrid" a secas (sería la región); solo con señales claras
const CAPITAL_TERMS = ['ayuntamiento de madrid', 'madrid capital', 'en la capital', 'de la capital', 'la capital madrilena', 'almeida', 'alcalde de madrid', 'policia municipal de madrid', 'samur', 'emt', 'madrid central', 'madrid rio', 'casa de campo', 'puerta del sol', 'gran via de madrid', 'plaza mayor de madrid', 'castellana', 'cibeles', 'atocha', 'lavapies', 'malasana', 'chueca', 'arganzuela', 'el retiro', 'parque del retiro', 'barrio de salamanca', 'distrito de salamanca', 'chamartin', 'tetuan', 'chamberi', 'fuencarral', 'el pardo', 'moncloa aravaca', 'aravaca', 'la latina', 'carabanchel', 'usera', 'vallecas', 'moratalaz', 'ciudad lineal', 'la elipa', 'hortaleza', 'villaverde', 'vicalvaro', 'san blas', 'canillejas', 'barajas', 'valdebebas', 'sanchinarro', 'las tablas', 'montecarmelo', 'mirasierra', 'ifema', 'bernabeu', 'cuatro torres', 'mercamadrid', 'valdemingomez'];

// Patrones de cada provincia: { s:' texto plano ', id (null = bloqueo), ctx, cap }
const patternCache = new Map();
function patternsFor(prov) {
  if (patternCache.has(prov)) return patternCache.get(prov);
  const pats = [];
  const local = new Set();
  for (const p of munisByProv.get(prov) || []) {
    if (p.id === CAPITAL_ID) continue;
    for (const n of namesOf(p)) {
      const s = flat(n);
      if (s.length < 3) continue;
      const toks = s.trim().split(' ');
      const single = toks.length === 1;
      const ctx = prov === '28'
        ? AMBIGUOUS.has(n) || (AMBIGUOUS.has(p.name) && n === p.name)
        : single && (toks[0].length <= 4 || STRICT.has(toks[0]));
      pats.push({ s, id: p.id, ctx, cap: single });
      local.add(s);
    }
  }
  if (prov === '28') for (const t of CAPITAL_TERMS) pats.push({ s: flat(t), id: CAPITAL_ID, ctx: false, cap: false });
  // Bloqueos: nombres más largos de otros municipios de España que contienen uno de esta provincia
  const blockers = new Set();
  for (const { s } of pats) {
    const toks = s.trim().split(' ');
    let best = null;
    for (const tok of toks) { const l = NAMES_BY_TOKEN.get(tok) || []; if (!best || l.length < best.length) best = l; }
    for (const other of best || []) if (other !== s && !local.has(other) && other.includes(s)) blockers.add(other);
  }
  for (const s of blockers) pats.push({ s, id: null, ctx: false, cap: false });
  pats.sort((a, b) => b.s.length - a.s.length);
  const res = { pats, strip: pats.filter((p) => p.id && p.id !== CAPITAL_ID && p.s.length > 6).map((p) => p.s) };
  patternCache.set(prov, res);
  return res;
}

const STREET_RE = /^(barrio|calle|avenida|avda|paseo|plaza|glorieta|ronda|parroquia|virgen|colegio|ies|ceip|sanguijuelas|estadio)$/;
const isMostlyUpper = (s) => { const l = s.replace(/[^A-Za-z]/g, ''); return l.length > 8 && l.replace(/[^A-Z]/g, '').length / l.length > 0.6; };
// ¿La coincidencia en [a,b) parece de verdad un lugar? (mayúscula, no es apellido, contexto si hace falta)
function okMatch(tc, a, ctx, cap, upper) {
  const prevTok = tc.slice(0, a).trim().split(' ').pop();
  const prevLow = prevTok.toLowerCase();
  if (cap && !upper) {
    const c1 = tc[a + 1], c2 = tc[a + 2];
    if (!/[A-Z]/.test(c1)) return false; // "la vera del río", "una silla"
    if (/[A-Z]/.test(c2 ?? '')) return false; // "IBI" (impuesto), siglas
    // "García Lorca", "Víctor Cáceres": palabra con mayúscula delante que no es de las permitidas
    if (a > 0 && /^[A-Z]/.test(prevTok) && !FUNC_WORDS.has(prevLow) && !/^\d/.test(prevTok)) return false;
  }
  const [w2 = '', w1 = ''] = ['', '', ...tc.slice(0, a).trim().toLowerCase().split(' ')].slice(-2);
  if (STREET_RE.test(w1) || (/^(de|del)$/.test(w1) && STREET_RE.test(w2))) return false; // "barrio de la Victoria", "calle Toledo"
  if (ctx) return a === 0 || CTX_WORDS.has(prevLow);
  return true;
}

// Ids de municipio de la provincia nombrados en el texto (sin solapes: "San Lorenzo de El Escorial" no cuenta como "El Escorial")
function findPlaces(str, prov) {
  const tc = flatCase(str), t = tc.toLowerCase(), upper = isMostlyUpper(tc);
  const taken = [];
  const ids = new Set();
  for (const { s, id, ctx, cap } of patternsFor(prov).pats) {
    let i = t.indexOf(s);
    while (i !== -1) {
      const a = i, b = i + s.length;
      const overlaps = taken.some(([x, y]) => a < y - 1 && b > x + 1);
      if (!overlaps && (id === null || okMatch(tc, a, ctx, cap, upper))) { taken.push([a, b]); if (id) ids.add(id); }
      i = t.indexOf(s, i + 1);
    }
  }
  return ids;
}

// ¿El titular nombra la provincia? -> { named, rejected } (rejected: aparece pero como apellido, p. ej. "Víctor Cáceres")
const provNameCache = new Map();
function provNamed(title, prov) {
  if (!provNameCache.has(prov)) {
    const pr = provinces.find((p) => p.id === prov);
    const names = prov === '28' ? ['Madrid'] : [...pr.name.split('/'), ...(PROV_ALIASES[prov] || [])];
    provNameCache.set(prov, names.map((n) => ({ s: flat(n), cap: !flat(n).trim().includes(' ') })));
  }
  const tc = flatCase(title), t = tc.toLowerCase(), upper = isMostlyUpper(tc);
  let named = false, rejected = false;
  for (const { s, cap } of provNameCache.get(prov)) {
    let i = t.indexOf(s);
    while (i !== -1) {
      if (prov === '28' || okMatch(tc, i, false, cap, upper)) named = true; else rejected = true;
      i = t.indexOf(s, i + 1);
    }
  }
  return { named, rejected: rejected && !named };
}

// ---------- Contexto regional ----------
const CCAA = [
  [['Andalucía', 'andaluz', 'andaluza', 'Junta de Andalucía'], ['04', '11', '14', '18', '21', '23', '29', '41']],
  [['Aragón', 'aragonés', 'aragonesa'], ['22', '44', '50']],
  [['Principado de Asturias', 'asturiano', 'asturiana'], ['33']],
  [['Mallorca', 'Menorca', 'Ibiza', 'Eivissa', 'Formentera', 'Govern balear'], ['07']],
  [['Canarias', 'canario', 'canaria'], ['35', '38']],
  [['Gran Canaria', 'Lanzarote', 'Fuerteventura'], ['35']],
  [['Tenerife', 'La Gomera', 'El Hierro'], ['38']],
  [['Castilla y León', 'Junta de Castilla y León'], ['05', '09', '24', '34', '37', '40', '42', '47', '49']],
  [['Castilla-La Mancha', 'Castilla La Mancha', 'castellanomanchego', 'castellanomanchega'], ['02', '13', '16', '19', '45']],
  [['Cataluña', 'Catalunya', 'catalán', 'catalana', 'Generalitat de Catalunya'], ['08', '17', '25', '43']],
  [['Comunidad Valenciana', 'Comunitat Valenciana', 'Generalitat Valenciana', 'valenciano', 'valenciana'], ['03', '12', '46']],
  [['Extremadura', 'extremeño', 'extremeña'], ['06', '10']],
  [['Galicia', 'gallego', 'gallega', 'Xunta'], ['15', '27', '32', '36']],
  [['Comunidad de Madrid', 'madrileño', 'madrileña'], ['28']],
  [['Región de Murcia', 'murciano', 'murciana'], ['30']],
  [['Navarra', 'navarro', 'navarra', 'Gobierno foral'], ['31']],
  [['País Vasco', 'Euskadi', 'vasco', 'vasca', 'Gobierno Vasco'], ['01', '20', '48']],
  [['La Rioja', 'riojano', 'riojana'], ['26']],
  [['Cantabria', 'cántabro', 'cántabra'], ['39']],
];
const BIG_CITIES = [['Bilbao', '48'], ['San Sebastián', '20'], ['Donostia', '20'], ['Vitoria', '01'], ['Santander', '39'], ['Oviedo', '33'], ['Gijón', '33'], ['Pamplona', '31'], ['Logroño', '26'], ['Vigo', '36'], ['Santiago de Compostela', '15'], ['Palma de Mallorca', '07'], ['Marbella', '29'], ['Jerez', '11'], ['Algeciras', '11'], ['Elche', '03'], ['Benidorm', '03'], ['Cartagena', '30'], ['Talavera', '45'], ['Ponferrada', '24'], ['Badalona', '08'], ['Sabadell', '08'], ['Terrassa', '08'], ['Hospitalet', '08'], ['Getafe', '28'], ['Móstoles', '28'], ['Alcalá de Henares', '28'], ['Olite', '31']];
const REGION_TERMS = [
  ...provinces.flatMap((p) => [...p.name.split('/'), ...(PROV_ALIASES[p.id] || [])].map((n) => [n, [p.id]])),
  ...CCAA.flatMap(([names, provs]) => names.map((n) => [n, provs])),
  ...BIG_CITIES.map(([n, p]) => [n, [p]]),
  ['Portugal', []], ['Andorra', []],
].map(([n, provs]) => [flat(n), provs]);
// Palabras que no sirven para decir "esto es de otra zona" (cuenca de un río, apellido León...)
const REGION_SKIP = new Set([' cuenca ', ' leon ', ' la palma ', ' navarra ', ' navarro ', ' canario ', ' canaria ', ' vasco ', ' vasca ', ' gallego ', ' gallega ', ' catalan ', ' catalana ', ' valenciano ', ' valenciana ', ' asturiano ', ' asturiana ', ' andaluz ', ' andaluza ', ' murciano ', ' murciana ', ' riojano ', ' riojana ', ' extremeno ', ' extremena ', ' madrileno ', ' madrilena ', ' aragones ', ' aragonesa ', ' cantabro ', ' cantabra ']);
const REGION_SKIP_28 = new Set([' lugo ', ' soria ', ' granada ', ' salamanca ', ' las palmas ']);
const otherCache = new Map();
function otherRegion(title, prov) {
  if (!otherCache.has(prov)) {
    const localNames = (munisByProv.get(prov) || []).flatMap(namesOf).map(flat);
    otherCache.set(prov, [...new Set(REGION_TERMS.filter(([s, provs]) => !provs.includes(prov) && !REGION_SKIP.has(s) && !(prov === '28' && REGION_SKIP_28.has(s)) && !localNames.some((n) => n.includes(s))).map(([s]) => s))]);
  }
  const t = flat(title);
  return otherCache.get(prov).some((r) => t.includes(r));
}
// Contexto local en el titular (no vale "Madrid" a secas: suele ser noticia regional)
const LOCAL_CTX_RE = / (mancomunidad|ayuntamiento|alcalde|alcaldesa|consistorio|municipio|municipal|vecinos|vecinas|pueblo|localidad|comarca|comarcal|concello|ajuntament|udala|pedania|diputacion|cabildo)/;
const MADRID_CTX_RE = / (sierra (norte|oeste|de guadarrama|de madrid)|henares|corredor|tajuna|jarama|lozoya|las vegas|cuenca del (tajo|alberche|guadarrama)|m \d{3}) /;
const provCtxCache = new Map();
const provCtx = (prov) => {
  if (!provCtxCache.has(prov)) {
    const pr = provinces.find((p) => p.id === prov);
    const names = [...pr.name.split('/'), ...(PROV_ALIASES[prov] || []), ...CCAA.filter(([, ps]) => ps.includes(prov)).flatMap(([n]) => n)];
    provCtxCache.set(prov, names.map(flat).filter((s) => !(prov === '28' && s === ' madrid ')));
  }
  return provCtxCache.get(prov);
};
const localCtx = (tF, prov) => LOCAL_CTX_RE.test(tF) || (prov === '28' && MADRID_CTX_RE.test(tF)) || provCtx(prov).some((s) => tF.includes(s));
// Medios locales/regionales (por el nombre del medio)
const LOCAL_SOURCE_RE = /madrid|sierra|henares|corredor|norte|sur |oeste|ayuntamiento|ajuntament|concello|telemadrid|zarabanda|senda|en pozuelo|correo|informados|diario de |diari|noticias de |gaceta|la mirada|onda (cero|madrid)|cadena ser|cope|soy de|tajo|jarama|tajuna|guadarrama|ideal|la verdad|levante|las provincias|el comercio|la nueva espana|faro de vigo|la voz de|heraldo|el norte de castilla|hoy|la opinion|informacion|el periodico de|segre|el punt|naciodigital|deia|berria|diario vasco|montanes|la rioja|canarias|la provincia|el dia|avisos|ultima hora|el adelantado|la cronica|cronica de|la tribuna|lanza|encastilla|radio|television|tv|comarca|digital de|a punt|ib3|tpa|aragon|navarra|galicia|extremadura|andalucia|cantabria|asturias|leonoticias|burgosconecta|salamanca24|zamora24|el bierzo|infobierzo|elplural|europa sur|area|viva/;
const localSource = (srcN, prov) => LOCAL_SOURCE_RE.test(' ' + srcN + ' ') || provCtx(prov).some((s) => (' ' + flat(srcN).trim() + ' ').includes(s));

// Titulares que son plantillas o ruido (páginas de servicio, estadísticas, el tiempo...)
const JUNK_RE = /^(el tiempo( en|$)|estadisticas|goleadores|oficina movil de atencion|clasificacion|resultados de la jornada|como llegar|alrededores de madrid|horoscopo)|farmacias de guardia|(precio|tarifa)s? de la luz|sorteo|eurodreams|bonoloto|primitiva|euromillones|cupon(azo)? de la once|^que ver en |^que hacer en |hoteles en |restaurantes en |casas rurales/;
const JUNK_SOURCES = new Set(['noticias del vino', 'www.madridcitytourism.com', 'besoccer es', 'besoccer', 'xataka', 'automovilismo canario', 'la vanguardia', 'el español', 'okdiario', 'tripadvisor', 'idealista', 'fotocasa', 'milanuncios', 'wikiloc', 'resultados de futbol', 'futbolme']);
const RSS_SOURCE_NAMES = new Set(FEEDS.flatMap((f) => f.google || []).map(norm));
const TEMPLATE_RE = /(resultados?.{0,40}elecciones|elecciones.{0,60}resultados?|quien gana en|escrutinio en|asi han votado|asi ha votado)/;

// ---------- Clasificación por palabras clave ----------
// Términos cortos (<= 4 letras) o acabados en '$' coinciden como palabra completa; el resto, como prefijo.
const CATEGORIES = {
  politica: ['pleno', 'alcald', 'concejal', 'edil', 'ediles', 'junta de gobierno', 'pp', 'psoe', 'vox', 'mas madrid', 'podemos', 'sumar', 'eleccion', 'electoral', 'votos', 'mocion', 'oposicion', 'gobierno', 'ayuso', 'almeida', 'asamblea de madrid', 'partido popular', 'socialista', 'ordenanza', 'diputad', 'senado', 'congreso de los diputados', 'ministr', 'consejer', 'parlament', 'generalitat', 'xunta', 'cabildo', 'politic', 'presupuesto', 'pedro sanchez', 'feijoo', 'iu', 'izquierda unida', 'grupo municipal', 'investidura', 'dimision', 'dimite'],
  sucesos: ['detenid', 'detiene', 'detencion', 'muere', 'muerto', 'muerta', 'fallec', 'herid', 'accidente', 'incendio', 'robo', 'robos', 'roba', 'hurto', 'ladron', 'agresi', 'agred', 'guardia civil', 'policia', 'apunal', 'atropell', 'tiroteo', 'okupa', 'desaparecid', 'investigado', 'investigada', 'juzgado', 'condena', 'juicio', 'asesin', 'homicid', 'crimen', 'estafa', 'arrest', 'rescat', 'suceso', 'bomberos', 'narco', 'droga', 'violencia de genero', 'machista', 'abuso sexual', 'agresor', 'victima', 'prision', 'carcel', 'tribunal', 'sentencia', 'fiscalia', 'samur', 'desalojo', 'explosion', 'fuga', 'cadaver'],
  transporte: ['trafico', 'carretera', 'metro$', 'metro de madrid', 'metro ligero', 'cercanias', 'autobus', 'emt', 'renfe', 'atasco', 'autovia', 'tren', 'trenes', 'aeropuerto', 'movilidad', 'aparcamiento', 'carril', 'interurbano', 'm 30', 'm 40', 'm 50', 'm 607', 'a 1', 'a 2', 'a 3', 'a 4', 'a 5', 'a 6', 'a 42', 'estacion', 'parada', 'vuelo', 'vuelos', 'conductor', 'taxi', 'patinete', 'bicimad', 'peaje', 'circulacion', 'cortes de trafico', 'linea 1', 'linea 2', 'linea 3', 'linea 4', 'linea 5', 'linea 6', 'linea 7', 'linea 8', 'linea 9', 'linea 10', 'linea 11', 'linea 12'],
  urbanismo: ['vivienda', 'urbanis', 'obra', 'construcc', 'piso', 'alquiler', 'plan general', 'licencia', 'barrio', 'parcela', 'reforma', 'rehabilit', 'calle', 'parque', 'asfalt', 'aceras', 'glorieta', 'rotonda', 'edificio', 'desarrollo urbano', 'promocion de', 'inmobiliari', 'demolicion', 'derribo', 'remodel', 'pavimenta', 'alumbrado publico'],
  economia: ['empresa', 'empleo', 'paro', 'comercio', 'inversion', 'euros', 'millones', 'impuesto', 'ibi', 'tasa', 'negocio', 'hosteler', 'industria', 'poligono', 'trabajador', 'huelga', 'precio', 'ventas', 'tienda', 'ayudas', 'subvencion', 'economi', 'autonomo', 'emprend', 'fondos europeos', 'contrato', 'despido', 'ere', 'sueldo', 'salario', 'factura', 'banco', 'loteria', 'gordo'],
  educacion_sanidad: ['colegio', 'instituto', 'universidad', 'hospital', 'centro de salud', 'sanidad', 'sanitari', 'medico', 'medica', 'medicina', 'alumn', 'escuela', 'educaci', 'educativ', 'profesor', 'docente', 'urgencias', 'paciente', 'donacion de sangre', 'salud', 'enfermer', 'vacun', 'gripe', 'clinica', 'ambulancia', 'summa', 'cancer', 'enfermedad', 'estudiante', 'beca', 'becas', 'guarderia', 'escuela infantil', 'formacion profesional', 'fp', 'ensenanza', 'residencia de mayores', 'dependencia', 'mental'],
  cultura: ['fiesta', 'concierto', 'festival', 'teatro', 'exposicion', 'cultura', 'cine', 'feria', 'navidad', 'navide', 'cabalgata', 'reyes magos', 'nochevieja', 'campanadas', 'luces', 'alumbrado navide', 'encendido', 'zambomba', 'villancico', 'musica', 'musical', 'libro', 'museo', 'belen', 'belenes', 'patrimonio', 'tradicion', 'espectaculo', 'mercadillo', 'pregon', 'certamen', 'biblioteca', 'danza', 'opera$', 'pelicula', 'actor', 'actriz', 'cantante', 'gastronom', 'artista', 'arte', 'banda sonora', 'pintura', 'escultura', 'poesia', 'literari', 'turismo', 'turistic', 'visita guiada', 'ruta', 'monumento', 'castillo', 'iglesia', 'ermita', 'romeria', 'carnaval', 'halloween', 'magia', 'circo', 'humor', 'flamenco', 'orquesta', 'coro'],
  deportes: ['futbol', 'cf', 'fc', 'ud', 'cd', 'c f', 'playoff', 'mundial', 'barca', 'club', 'liga', 'baloncesto', 'atleti', 'atletico', 'atletismo', 'real madrid', 'rayo vallecano', 'getafe cf', 'leganes cf', 'copa', 'champions', 'carrera popular', 'san silvestre', 'maraton', 'cross', 'deport', 'balonmano', 'tenis', 'padel', 'golf', 'ciclis', 'natacion', 'voleibol', 'rugby', 'gol', 'goles', 'entrenador', 'jugador', 'laliga', 'campeonato', 'campeon', 'torneo', 'medalla', 'olimpi', 'estadio', 'polideportivo', 'derbi', 'rallye', 'rally', 'futbol sala', 'gimnasia', 'karate', 'judo', 'ajedrez', 'senderis', 'trail', 'triatlon'],
  medio_ambiente: ['contaminaci', 'arbol', 'arbolado', 'residuo', 'basura', 'reciclaje', 'rio', 'clima', 'medio ambiente', 'medioambient', 'sostenib', 'sequia', 'lluvia', 'temporal', 'dana', 'aemet', 'nieve', 'nevada', 'monte$', 'montes', 'fauna', 'caza', 'vertedero', 'depuradora', 'lince', 'animal', 'forestal', 'reforest', 'plantacion', 'zonas verdes', 'zona verde', 'emisiones', 'calidad del aire', 'ozono', 'embalse', 'pantano', 'canal de isabel ii', 'frio', 'heladas', 'helada', 'invern', 'inclemencias', 'quitanieves', 'sal en las calles', 'ola de calor', 'temperatura', 'jabali', 'mascota', 'perros', 'gatos', 'ecolog', 'incendio forestal', 'biodiversidad', 'humedal', 'parque nacional', 'parque regional', 'aves', 'cigüen', 'cigüena', 'lobo', 'agua'],
};
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t) => {
  const whole = t.endsWith('$') || t.length <= 4;
  const w = norm(t.replace(/\$$/, '')).replace(/[^a-z0-9ñ]+/g, ' ');
  return esc(w) + (whole ? '(?= )' : '');
};
const CAT_RE = Object.entries(CATEGORIES).map(([cat, terms]) => [cat, new RegExp(' (' + terms.map(termRe).join('|') + ')')]);
// Términos "débiles": si una categoría solo se activa por ellos y otra tiene un término fuerte, se descarta
const WEAK = { urbanismo: ['calle', 'parque', 'barrio', 'obra'], medio_ambiente: ['arbol', 'agua', 'frio', 'temperatura', 'rio', 'animal'], economia: ['euros', 'millones', 'precio', 'contrato'], politica: ['gobierno', 'presupuesto'], educacion_sanidad: ['salud', 'mental'], cultura: ['ruta', 'arte', 'luces', 'encendido'], sucesos: ['victima', 'tribunal'] };
const STRONG_RE = Object.fromEntries(Object.entries(CATEGORIES).map(([cat, terms]) => {
  const strong = terms.filter((t) => !(WEAK[cat] || []).includes(t));
  return [cat, new RegExp(' (' + strong.map(termRe).join('|') + ')')];
}));
const SPORT_TEAM = / (real madrid|atletico de madrid|atleti|real zaragoza|real betis|real sociedad|barca|fc barcelona|rayo vallecano|getafe cf|cd leganes|ad alcorcon|cf fuenlabrada|rayo majadahonda|ud sanse|inter de madrid|sevilla fc|valencia cf|villarreal|athletic|osasuna|celta|deportivo|espanyol|real oviedo|sporting|racing|real valladolid|ud almeria|cadiz cf|malaga cf|granada cf|elche cf|levante ud|rcd mallorca|ud las palmas|cd tenerife) /;
// Se quitan antes los nombres de municipio de la provincia ("Boadilla del Monte" no es medio ambiente)
const classifyText = (s, prov) => {
  let t = flat(s);
  for (const n of patternsFor(prov).strip) if (t.includes(n)) t = t.split(n).join(' ');
  let cats = CAT_RE.filter(([, re]) => re.test(t)).map(([c]) => c);
  const strong = cats.filter((c) => STRONG_RE[c].test(t));
  if (strong.length) cats = strong;
  if (SPORT_TEAM.test(t)) {
    if (!cats.includes('deportes')) cats.push('deportes');
    cats = cats.filter((c) => c !== 'politica' || / (ayuso|almeida|pleno|alcald|psoe|pp|vox) /.test(t));
  }
  return cats;
};
const classify = (title, desc, prov) => {
  const cats = classifyText(title, prov);
  if (cats.length) return cats;
  const d = desc ? classifyText(desc.slice(0, 220), prov) : [];
  return d.length ? d : ['general'];
};

// ---------- Red ----------
// Google: separación mínima entre peticiones (GAP_MS), que se alarga sola si aparece un 429
let gap = Math.max(0, +(process.env.GAP_MS || 150));
let nextSlot = 0;
const stats = { requests: 0, http429: 0, otherErrors: 0 };
async function gate() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gap;
  if (at > now) await sleep(at - now);
}
async function fetchText(url, { retries = 2, accept = 'application/rss+xml, application/xml, text/xml, */*', google = false } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (google) { await gate(); stats.requests++; }
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
      if (res.status === 429) {
        if (google) {
          stats.http429++;
          gap = Math.min(3000, Math.round(gap * 1.5) + 100); // más despacio a partir de ahora
          nextSlot = Math.max(nextSlot, Date.now() + 10000 * (attempt + 1)); // y pausa general
        }
        throw new Error('HTTP 429');
      }
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return { error: `HTTP ${res.status}` }; // 4xx: no se reintenta
      return { body: await res.text() };
    } catch (e) {
      last = e.name === 'TimeoutError' ? 'timeout' : String(e.message || e);
      if (attempt < retries) await sleep(1500 * (attempt + 1));
    }
  }
  if (google && last !== 'HTTP 429') stats.otherErrors++;
  return { error: last };
}
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const parseDate = (s) => { const d = new Date(String(s ?? '').trim()); return isNaN(d) ? null : d; };

// ---------- Google News ----------
const gnUrl = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=es&gl=ES&ceid=ES:es`;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
async function googleItems(q) {
  const r = await fetchText(gnUrl(q), { google: true });
  if (r.error) return { error: r.error, items: [] };
  try { return { items: asArray(parser.parse(r.body)?.rss?.channel?.item) }; } catch { return { error: 'XML inválido', items: [] }; }
}
async function fetchGoogle(place) {
  // Google News devuelve como mucho 100 resultados por consulta: en provincias (que lo saturan)
  // se piden dos ventanas, últimos 2 días y días 3-7, para cubrir la semana entera
  const queries = place.level === 'provincia'
    ? [`${place.query} when:2d`, `${place.query} after:${ymd(Date.now() - DAYS * 86400e3)} before:${ymd(Date.now() - 86400e3)}`]
    : [`${place.query} when:${DAYS}d`];
  const res = [];
  for (const q of queries) res.push(await googleItems(q));
  if (res.every((r) => r.error)) return { error: res[0].error, items: [] };
  const items = res.flatMap((r) => r.items);
  const prov = place.prov;
  const isMuni = place.level === 'municipio';
  const isCapital = place.id === CAPITAL_ID;
  const placeFlat = namesOf(place).map(flat);
  const seen = new Set();
  let templates = 0, media = 0;
  const fallback = [];
  const out = [];
  for (const it of items) {
    const rawSource = decode(text(it.source)).trim();
    let title = decode(text(it.title)).trim();
    if (rawSource && title.endsWith(` - ${rawSource}`)) title = title.slice(0, -(rawSource.length + 3)).trim();
    const source = cleanSource(rawSource);
    const date = parseDate(it.pubDate);
    if (!title || !date || +date < cutoff) continue;
    const key = titleKey(title);
    if (seen.has(key)) continue; // la misma nota en varios medios
    seen.add(key);
    const tN = norm(title), tF = flat(title), srcN = norm(source);
    let namesPlace;
    if (isMuni) {
      const hits = findPlaces(title, prov);
      if (isCapital) namesPlace = hits.has(CAPITAL_ID) || (/ madrid /.test(tF) && !/ (comunidad|region) de madrid /.test(tF) && hits.size === 0);
      else namesPlace = hits.has(place.id) || (prov === '28' && !AMBIGUOUS.has(place.name) && placeFlat.some((n) => tF.includes(n)));
      // Si el titular habla de otro municipio de la provincia y no de este, se descarta
      if (!namesPlace && [...hits].some((id) => id !== place.id)) continue;
      // El propio medio del pueblo (p. ej. "Ayuntamiento de Boadilla del Monte") cuenta como mención
      if (!namesPlace && !isCapital && placeFlat.some((n) => flat(source).includes(n))) namesPlace = true;
    } else {
      const r = provNamed(title, prov);
      if (r.rejected) continue; // "Víctor Cáceres": el nombre es un apellido
      namesPlace = r.named;
    }
    if (JUNK_RE.test(tN)) continue;
    if (!namesPlace) {
      if (JUNK_SOURCES.has(srcN)) continue;
      if (otherRegion(title, prov)) continue; // habla de otra zona
      if (isMuni && prov === '28' && RSS_SOURCE_NAMES.has(srcN)) continue; // medio que ya leemos por RSS
      if (isMuni && !isCapital) {
        if ([...findPlaces(source, prov)].some((id) => id !== place.id)) continue; // medio de otro pueblo
        // Fuera de Madrid (sin feeds propios) se exige las dos cosas: contexto local en el titular y medio local
        const accept = prov === '28' ? localCtx(tF, prov) || localSource(srcN, prov) : LOCAL_CTX_RE.test(tF) && localSource(srcN, prov);
        if (!accept) {
          // Dudosa: en Madrid solo se usa como relleno si el municipio se queda casi vacío; fuera, se descarta
          if (prov === '28' && fallback.length < MIN_ITEMS) fallback.push({ title, link: it.link, source, date: date.toISOString(), cats: classify(title, '', prov), confidence: 'media', origin: 'google' });
          continue;
        }
      }
      if (isMuni && ++media > MAX_MEDIA_MUNI) continue;
    }
    // Páginas automáticas de resultados electorales: ninguna en municipios, como mucho 2 en provincias
    if (TEMPLATE_RE.test(tN) && (isMuni || ++templates > 2)) continue;
    out.push({
      title,
      link: it.link,
      source,
      date: date.toISOString(),
      cats: classify(title, '', prov),
      // "alta" si el titular nombra el lugar; "media" si solo aparece en el cuerpo
      confidence: namesPlace ? 'alta' : 'media',
      origin: 'google',
    });
  }
  return { items: out, fallback };
}

// ---------- Feeds RSS de medios de Madrid ----------
async function fetchFeed(feed) {
  const items = [];
  const maxPages = feed.paged ? 6 : 1;
  let error, firstLink;
  for (let page = 1; page <= maxPages; page++) {
    const url = page === 1 ? feed.url : feed.url + (feed.url.includes('?') ? '&' : '?') + 'paged=' + page;
    const r = await fetchText(url, { retries: page === 1 ? 2 : 1 });
    if (r.error) { if (page === 1) error = r.error; break; }
    let xml;
    try { xml = parser.parse(r.body); } catch { if (page === 1) error = 'XML inválido'; break; }
    const raw = asArray(xml?.rss?.channel?.item ?? xml?.feed?.entry);
    if (!raw.length) { if (page === 1) error = 'feed vacío'; break; }
    const link0 = text(raw[0].link?.['@_href'] ?? raw[0].link);
    if (page > 1 && link0 === firstLink) break; // el sitio ignora ?paged
    firstLink ??= link0;
    let oldest = Infinity;
    for (const it of raw) {
      const date = parseDate(text(it.pubDate ?? it['dc:date'] ?? it.published ?? it.updated));
      if (!date) continue;
      oldest = Math.min(oldest, +date);
      if (+date < cutoff || +date > Date.now() + 86400e3) continue;
      const title = stripHtml(text(it.title));
      const link = String(text(it.link?.['@_href'] ?? it.link) || text(it.guid)).trim();
      const desc = stripHtml(text(it.description ?? it.summary) || text(it['content:encoded']).slice(0, 1500)).slice(0, 600);
      if (title && link) items.push({ title, link, desc, date, source: feed.name });
    }
    if (oldest < cutoff) break;
    await sleep(200);
  }
  return { items, error };
}
const idByName28 = new Map((munisByProv.get('28') || []).map((p) => [p.name, p.id]));
function assignRss(item, feed) {
  const inTitle = findPlaces(item.title, '28');
  const inDesc = findPlaces(item.desc, '28');
  const all = new Set([...inTitle, ...inDesc]);
  const many = all.size > 4; // resúmenes que nombran muchos pueblos
  const targets = [];
  for (const id of all) targets.push({ id, confidence: inTitle.has(id) || (!many && inDesc.has(id)) ? 'alta' : 'media' });
  if (!targets.length) {
    const def = feed.place && idByName28.get(feed.place);
    const txt = flat(item.title + ' ' + item.desc);
    const madrid = / (madrid|madrilen\w*|comunidad|regional|ayuso) /.test(txt);
    // Medio de un solo pueblo: lo que no nombra ningún lugar va a ese pueblo si parece local;
    // lo demás (noticias nacionales que también publica) va a la región solo si menciona Madrid
    if (def && (LOCAL_CTX_RE.test(txt) || MADRID_CTX_RE.test(txt) || (!madrid && def !== CAPITAL_ID))) targets.push({ id: def, confidence: 'media' });
    else if (madrid) targets.push({ id: '28', confidence: 'alta' });
    else if (!def) targets.push({ id: '28', confidence: 'media' });
  }
  return targets;
}

// ---------- Estado previo (archivos locales o web publicada) ----------
async function loadPrev() {
  const base = PREV_DATA_URL ? PREV_DATA_URL.replace(/\/?$/, '/') : '';
  const info = { local: 0, remote: 0, failed: 0 };
  const get = async (file) => {
    const local = `${OUT_DIR}/${file}`;
    if (existsSync(local)) {
      try { const j = JSON.parse(readFileSync(local, 'utf8')); info.local++; return j; } catch { /* se intenta en remoto */ }
    }
    if (!base) return null;
    const r = await fetchText(base + file, { retries: 2, accept: 'application/json' });
    if (r.error) { info.failed++; return null; }
    try { const j = JSON.parse(r.body); info.remote++; return j; } catch { info.failed++; return null; }
  };
  const files = ['index.json', ...provinces.map((p) => `${p.id}.json`)];
  const out = {};
  await pool(files, 8, async (f) => { out[f] = await get(f); });
  const prov = {};
  for (const p of provinces) prov[p.id] = out[`${p.id}.json`]?.places ?? {};
  return { index: out['index.json']?.places ?? {}, prov, info };
}

async function pool(list, n, fn) {
  const q = [...list];
  await Promise.all(Array.from({ length: n }, async () => { while (q.length) await fn(q.shift()); }));
}
const fresh = (items) => (items || []).filter((i) => i.date >= cutoffIso);
function mergeItems(lists, cap, fallback = []) {
  const seen = new Set();
  const merged = [];
  const push = (it) => { const k = titleKey(it.title); if (seen.has(k) || it.date < cutoffIso) return; seen.add(k); merged.push(it); };
  for (const l of lists) for (const it of l) push(it);
  for (const it of fallback) { if (merged.length >= MIN_ITEMS) break; push(it); }
  merged.sort((a, b) => b.date.localeCompare(a.date));
  return merged.slice(0, cap);
}

// ---------- Ejecución ----------
const generatedAt = new Date().toISOString();
const prev = await loadPrev();
console.log(`Estado previo: ${prev.info.local} archivos locales, ${prev.info.remote} descargados${prev.info.failed ? `, ${prev.info.failed} no disponibles` : ''}`);

const feedStats = [];
const rssByPlace = new Map();
const results = new Map(); // id -> resultado de Google
let attempted = 0, failed = 0;
async function runPlace(p) {
  attempted++;
  let r;
  try { r = await fetchGoogle(p); } catch (e) { r = { error: String(e.message || e), items: [] }; }
  if (r.error) failed++;
  results.set(p.id, r);
}

// 1) Provincias (y en paralelo, los feeds RSS)
const rssDone = pool(FEEDS, RSS_CONCURRENCY, async (f) => {
  let r;
  try { r = await fetchFeed(f); } catch (e) { r = { items: [], error: String(e.message || e) }; }
  feedStats.push({ name: f.name, ok: !r.error || r.items.length > 0, items: r.items.length, ...(r.error ? { error: r.error } : {}) });
  for (const it of r.items) {
    for (const { id, confidence } of assignRss(it, f)) {
      if (!rssByPlace.has(id)) rssByPlace.set(id, []);
      rssByPlace.get(id).push({
        title: it.title, link: it.link, source: cleanSource(it.source), date: it.date.toISOString(),
        cats: classify(it.title, it.desc, '28'), confidence, origin: 'rss',
      });
    }
  }
});
await pool(provinces, CONCURRENCY, runPlace);
const tProv = Date.now();
console.log(`Provincias: ${provinces.length} en ${((tProv - t0) / 1000).toFixed(0)} s`);

// 2) Lote de municipios: Madrid siempre + BATCH del resto
const mentioned = new Map(); // id -> nº de titulares de su provincia que lo nombran
for (const p of provinces) {
  const items = [...(results.get(p.id)?.items || []), ...fresh(prev.index[p.id]?.items)];
  for (const it of items) for (const id of findPlaces(it.title, p.id)) mentioned.set(id, (mentioned.get(id) || 0) + 1);
}
const prevEntry = (m) => prev.prov[m.prov]?.[m.id];
const madrid = munisByProv.get('28') || [];
const rest = munis.filter((m) => m.prov !== '28');
const never = rest.filter((m) => !prevEntry(m)?.fetchedAt);
const seenBefore = rest.filter((m) => prevEntry(m)?.fetchedAt).sort((a, b) => prevEntry(a).fetchedAt.localeCompare(prevEntry(b).fetchedAt));
// Nunca recogidos: capitales, luego nombrados en noticias de su provincia, luego el resto alternando provincias
const caps = never.filter((m) => CAPITALS.has(m.id));
const ment = never.filter((m) => !CAPITALS.has(m.id) && mentioned.has(m.id)).sort((a, b) => mentioned.get(b.id) - mentioned.get(a.id));
const others = never.filter((m) => !CAPITALS.has(m.id) && !mentioned.has(m.id));
const byProv = new Map();
for (const m of others) { if (!byProv.has(m.prov)) byProv.set(m.prov, []); byProv.get(m.prov).push(m); }
const roundRobin = [];
for (let i = 0, added = true; added; i++) { added = false; for (const l of byProv.values()) if (l[i]) { roundRobin.push(l[i]); added = true; } }
const batch = [...caps, ...ment, ...roundRobin, ...seenBefore].slice(0, BATCH);
console.log(`Municipios: ${madrid.length} de Madrid + lote de ${batch.length} (nunca recogidos: ${never.length}; capitales ${caps.length}, nombrados en noticias ${ment.length})`);

const queue = [...madrid, ...batch];
let skipped = 0, doneMunis = 0;
await pool(queue, CONCURRENCY, async (m) => {
  if (m.prov !== '28' && Date.now() - t0 > MAX_SECONDS * 1000) { skipped++; return; } // tope de tiempo
  await runPlace(m);
  if (++doneMunis % 100 === 0) process.stdout.write(`  municipios: ${doneMunis}/${queue.length} · ${((Date.now() - t0) / 1000).toFixed(0)} s · 429: ${stats.http429}\n`);
});
await rssDone;

// 3) Fusión con el estado previo y escritura
const fetchedAt = new Date().toISOString();
const index = { generatedAt, days: DAYS, places: {}, coverage: {} };
for (const p of provinces) {
  const r = results.get(p.id);
  const rss = rssByPlace.get(p.id) || [];
  const cap = p.id === '28' ? MAX_REGION : MAX_PER_PLACE;
  let items;
  if (r && !r.error) {
    const merged = mergeItems([rss, r.items], Infinity, r.fallback);
    if (merged.length > cap) {
      // Reparto de la semana: como mucho la mitad del cupo para los 2 últimos días
      const limit = new Date(Date.now() - 2 * 86400e3).toISOString();
      const recent = merged.filter((i) => i.date >= limit), older = merged.filter((i) => i.date < limit);
      const nr = Math.min(recent.length, Math.max(cap / 2, cap - older.length));
      items = [...recent.slice(0, nr), ...older.slice(0, cap - nr)];
    } else items = merged;
  } else {
    items = mergeItems([rss, fresh(prev.index[p.id]?.items)], cap); // Google falló: se conserva lo anterior
  }
  index.places[p.id] = { name: p.name, level: 'provincia', items };
}

mkdirSync(OUT_DIR, { recursive: true });
let newMuniItems = [];
for (const p of provinces) {
  const placesOut = {};
  for (const m of munisByProv.get(p.id)) {
    const old = prev.prov[p.id]?.[m.id];
    const r = results.get(m.id);
    if (r && !r.error) {
      const items = mergeItems([rssByPlace.get(m.id) || [], r.items, fresh(old?.items)], MAX_PER_PLACE, r.fallback);
      placesOut[m.id] = { name: m.name, level: 'municipio', fetchedAt, items };
      newMuniItems.push(...items.filter((i) => !old?.items?.some((o) => o.link === i.link)).map((i) => ({ ...i, place: m.name, prov: m.prov })));
    } else if (old?.fetchedAt) {
      // No recogido en esta ejecución (o falló): se conserva, sin noticias de más de 7 días
      placesOut[m.id] = { name: m.name, level: 'municipio', fetchedAt: old.fetchedAt, items: mergeItems([rssByPlace.get(m.id) || [], fresh(old.items)], MAX_PER_PLACE) };
    }
  }
  writeFileSync(`${OUT_DIR}/${p.id}.json`, JSON.stringify({ generatedAt, places: placesOut }));
  index.coverage[p.id] = { total: munisByProv.get(p.id).length, fetched: Object.keys(placesOut).length };
}
writeFileSync(`${OUT_DIR}/index.json`, JSON.stringify(index));
// Formato antiguo: ya no se usa
if (existsSync('public/data/news.json')) rmSync('public/data/news.json');

// ---------- Resumen ----------
const secs = ((Date.now() - t0) / 1000).toFixed(0);
const cov = Object.values(index.coverage).reduce((a, c) => ({ total: a.total + c.total, fetched: a.fetched + c.fetched }), { total: 0, fetched: 0 });
feedStats.sort((a, b) => b.items - a.items);
console.log(`\nHecho en ${secs} s · búsquedas en esta ejecución: ${attempted} (peticiones HTTP a Google: ${stats.requests}) · fallidas: ${failed} · respuestas 429: ${stats.http429} · separación final: ${gap} ms`);
if (skipped) console.log(`  ${skipped} municipios del lote se quedan para el siguiente turno (tope de ${MAX_SECONDS} s)`);
console.log(`Feeds RSS: ${feedStats.filter((f) => f.ok).length}/${FEEDS.length} OK${feedStats.some((f) => !f.ok) ? ' · fallan: ' + feedStats.filter((f) => !f.ok).map((f) => `${f.name} (${f.error})`).join(', ') : ''}`);
console.log(`Cobertura: ${cov.fetched}/${cov.total} municipios recogidos alguna vez (${((cov.fetched / cov.total) * 100).toFixed(1)} %)`);
const thisRun = munis.filter((m) => results.has(m.id) && !results.get(m.id).error);
const withNews = thisRun.filter((m) => fresh(results.get(m.id).items).length > 0).length;
console.log(`Municipios buscados ahora: ${thisRun.length} · con alguna noticia: ${withNews}`);
const size = (f) => (statSync(`${OUT_DIR}/${f}`).size / 1024).toFixed(0) + ' KB';
const biggest = provinces.map((p) => [p.id, statSync(`${OUT_DIR}/${p.id}.json`).size]).sort((a, b) => b[1] - a[1]).slice(0, 3);
console.log(`Tamaños: index.json ${size('index.json')} · mayores: ${biggest.map(([id]) => `${id}.json ${size(`${id}.json`)}`).join(', ')}`);

if (process.argv.includes('--sample')) {
  const all = Object.values(index.places).flatMap((p) => p.items.map((i) => ({ ...i, place: p.name }))).concat(newMuniItems);
  const step = Math.max(1, Math.floor(all.length / 40));
  console.log('\nMuestra de clasificación:');
  for (let i = 0; i < all.length && i / step < 40; i += step) console.log(`  [${all[i].cats.join(',')}] ${all[i].title.slice(0, 110)}  — ${all[i].place} (${all[i].origin}, ${all[i].confidence})`);
}

// Si falla más de la mitad de las búsquedas de esta ejecución, se marca error para no publicar
// (la versión anterior sigue en línea)
if (failed > attempted / 2) {
  console.error('Demasiados errores: no se publica esta actualización.');
  process.exitCode = 1;
}
