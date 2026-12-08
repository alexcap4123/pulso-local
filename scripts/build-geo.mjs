// Prepara la geografía del mapa a partir de es-atlas (datos del IGN con códigos INE).
// Salida: public/data/geo.json (TopoJSON con CCAA, provincias y municipios de Madrid)
//         scripts/places.json (lista de lugares que se consultan al recoger noticias)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { feature } from 'topojson-client';
import { topology } from 'topojson-server';
import { presimplify, simplify, quantile } from 'topojson-simplify';

const src = JSON.parse(readFileSync('raw/es-atlas-municipalities.json', 'utf8'));

// Comunidad autónoma de cada provincia (código INE de provincia -> código INE de CCAA)
const PROV_TO_CCAA = {
  '04': '01', '11': '01', '14': '01', '18': '01', '21': '01', '23': '01', '29': '01', '41': '01',
  '22': '02', '44': '02', '50': '02', '33': '03', '07': '04', '35': '05', '38': '05', '39': '06',
  '05': '07', '09': '07', '24': '07', '34': '07', '37': '07', '40': '07', '42': '07', '47': '07', '49': '07',
  '02': '08', '13': '08', '16': '08', '19': '08', '45': '08', '08': '09', '17': '09', '25': '09', '43': '09',
  '03': '10', '12': '10', '46': '10', '06': '11', '10': '11', '15': '12', '27': '12', '32': '12', '36': '12',
  '28': '13', '30': '14', '31': '15', '01': '16', '48': '16', '20': '16', '26': '17', '51': '18', '52': '19',
};

const fc = (name, filter = () => true) => {
  const f = feature(src, src.objects[name]);
  f.features = f.features.filter(filter);
  return f;
};

const regions = fc('autonomous_regions', (f) => /^\d\d$/.test(f.id) && +f.id <= 19);
const provinces = fc('provinces', (f) => PROV_TO_CCAA[f.id]);
provinces.features.forEach((f) => (f.properties.ccaa = PROV_TO_CCAA[f.id]));
const munis = fc('municipalities', (f) => PROV_TO_CCAA[String(f.id).slice(0, 2)]);
const provName = Object.fromEntries(provinces.features.map((f) => [f.id, f.properties.name]));

const slim = (t, q = 0.35) => { t = presimplify(t); return simplify(t, quantile(t, q)); };
writeFileSync('public/data/geo.json', JSON.stringify(slim(topology({ regions, provinces }, 1e5))));

// Un archivo de municipios por provincia: el mapa lo carga al entrar en ella
mkdirSync('public/data/geo', { recursive: true });
for (const pid of Object.keys(PROV_TO_CCAA)) {
  const fcP = { type: 'FeatureCollection', features: munis.features.filter((f) => f.id.startsWith(pid)) };
  writeFileSync(`public/data/geo/${pid}.json`, JSON.stringify(slim(topology({ municipios: fcP }, 1e5), 0.3)));
}

// --- Lugares a consultar ---------------------------------------------------
const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const nameCount = {};
for (const m of munis.features) for (const part of m.properties.name.split('/')) nameCount[norm(part)] = (nameCount[norm(part)] || 0) + 1;

// Nombres que también son palabras comunes o lugares de fuera: se añade la provincia a la búsqueda
const AMBIGUOS = new Set(['pinto', 'meco', 'lozoya', 'los molinos', 'el molar', 'el alamo', 'el boalo', 'corpa',
  'batres', 'ambite', 'madarcos', 'patones', 'somosierra', 'valdemoro', 'el escorial', 'tres cantos', 'la cabrera',
  'robregordo', 'la hiruela', 'el atazar', 'el vellon', 'el berrueco', 'navalagamella', 'estremera', 'chinchon',
  'toro', 'leon', 'mieres', 'lena', 'llanes', 'ponga', 'teba', 'ojen', 'rute', 'baza', 'roda', 'cabra', 'osuna',
  'vera', 'ronda', 'jaca', 'mora', 'pego', 'ubeda', 'linares', 'arenas', 'nava', 'cuevas', 'lucena', 'palma']);
// Capitales y grandes ciudades: su nombre basta (las de nombre igual a la provincia se marcan con "ciudad")
const places = [];
for (const m of munis.features) {
  const pid = m.id.slice(0, 2);
  const name = m.properties.name;
  const prov = provName[pid].split('/').pop();
  const parts = name.split('/');
  const ambiguous = parts.some((p) => nameCount[norm(p)] > 1 || AMBIGUOS.has(norm(p)) || norm(p).length <= 5);
  let query = parts.map((p) => `"${p}"`).join(' OR ');
  if (parts.length > 1) query = `(${query})`;
  if (m.id === '28079') query = '"Ayuntamiento de Madrid" OR "Madrid capital" OR Almeida';
  else if (parts.some((p) => norm(p) === norm(prov) || provName[pid].split('/').map(norm).includes(norm(p)))) query += ' (ayuntamiento OR ciudad OR alcalde OR alcaldesa)';
  else if (ambiguous) query += ` ${prov}`;
  places.push({ id: m.id, level: 'municipio', prov: pid, name, query });
}
for (const p of provinces.features) {
  const name = p.properties.name;
  let query = name.split('/').map((x) => `"${x}"`).join(' OR ');
  if (p.id === '28') query = '"Comunidad de Madrid" OR "región madrileña"';
  places.push({ id: p.id, level: 'provincia', prov: p.id, name, query });
}
writeFileSync('scripts/places.json', JSON.stringify(places));
// Índice ligero para el buscador: [id, nombre]
writeFileSync('public/data/places-index.json', JSON.stringify(places.map((p) => [p.id, p.name])));
console.log(`geo.json · ${regions.features.length} CCAA · ${provinces.features.length} provincias · ${munis.features.length} municipios en 52 archivos`);
console.log(`places.json: ${places.length} lugares`);
