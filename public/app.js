/* Pulso Local
   Mapa de España por provincias; al abrir una provincia se cargan bajo demanda sus municipios.
   Datos: data/geo.json (regiones y provincias), data/geo/PP.json (municipios de cada provincia),
   data/news/index.json (noticias por provincia y cobertura), data/news/PP.json (noticias por municipio)
   y data/places-index.json (buscador). Un municipio ausente en data/news/PP.json aún no se ha recogido.
   Los items pueden traer campos opcionales (p. ej. origin: 'google' | 'rss'); se ignoran si no se usan. */

const CATS = {
  all: { label: 'Todas', color: '#1d1b18', dark: '#ece6da' },
  politica: { label: 'Política', color: '#9f1239', dark: '#fb7185' },
  sucesos: { label: 'Sucesos', color: '#334155', dark: '#a5b4c8' },
  economia: { label: 'Economía', color: '#047857', dark: '#34d399' },
  urbanismo: { label: 'Urbanismo y vivienda', color: '#a16207', dark: '#fbbf24' },
  transporte: { label: 'Transporte', color: '#0369a1', dark: '#38bdf8' },
  educacion_sanidad: { label: 'Educación y sanidad', color: '#6d28d9', dark: '#a78bfa' },
  cultura: { label: 'Cultura y fiestas', color: '#be185d', dark: '#f472b6' },
  deportes: { label: 'Deportes', color: '#0e7490', dark: '#22d3ee' },
  medio_ambiente: { label: 'Medio ambiente', color: '#4d7c0f', dark: '#a3e635' },
  general: { label: 'Otras', color: '#78716c', dark: '#a8a29e' },
};
const CCAA = {
  '01': 'Andalucía', '02': 'Aragón', '03': 'Asturias', '04': 'Illes Balears', '05': 'Canarias', '06': 'Cantabria',
  '07': 'Castilla y León', '08': 'Castilla-La Mancha', '09': 'Cataluña', '10': 'Comunitat Valenciana', '11': 'Extremadura',
  '12': 'Galicia', '13': 'Comunidad de Madrid', '14': 'Región de Murcia', '15': 'Navarra', '16': 'País Vasco',
  '17': 'La Rioja', '18': 'Ceuta', '19': 'Melilla',
};
const PAGE = 20;
const STALE_H = 6; // a partir de estas horas los datos se consideran antiguos
const H = 3600e3;
const RELOAD_MS = 10 * 60e3;

const state = { cat: 'all', sel: null, shown: PAGE, hours: 168, strict: false, q: null, sort: 'recent', mP: null, mM: null };
let news, topo, provinces, byId = new Map(), neighbors = new Map(), placeTokens = new Set();
let svg, g, mg, path, zoom, width, height, provScale, muniScale, lastSize = [0, 0], lastK = 0;
// Provincias con municipios cargados: pp -> { status: 'loading'|'ready'|'error', feats, data, loadedAt, err }
const provs = new Map();
let cur = null; // provincia abierta (código de 2 cifras) o null en la vista de España
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
const narrowMQ = matchMedia('(max-width: 860px)');

const $ = (id) => document.getElementById(id);
const rtf = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });
function ago(iso) {
  const s = (new Date(iso) - Date.now()) / 1000;
  const units = [['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, n] of units) if (Math.abs(s) >= n || u === 'minute') return rtf.format(Math.round(s / n), u);
}
const catColor = (k) => (darkMQ.matches ? CATS[k]?.dark : CATS[k]?.color) ?? '#888';

/* ---------- Tiempo de referencia ----------
   Con datos frescos los periodos se cuentan desde ahora. Si la recogida se ha parado (datos de más de 6 h),
   se cuentan desde la última actualización para que "últimas 24 h" no quede vacío sin motivo. */
const dataAgeH = () => (Date.now() - new Date(news.generatedAt)) / H;
const isStale = () => dataAgeH() > STALE_H;
const refNow = () => (isStale() ? +new Date(news.generatedAt) : Date.now());
const T = (i) => (i._t ??= +new Date(i.date));

/* ---------- Lugares ---------- */
const isMuni = (id) => id?.length === 5;
const provOf = (id) => id?.slice(0, 2);
const ready = (pp) => provs.get(pp)?.status === 'ready';
// Registro de noticias de un lugar: provincias en index.json, municipios en el PP.json de su provincia
const placeRec = (id) => (isMuni(id) ? provs.get(provOf(id))?.data?.places[id] : news.places[id]);
// Un municipio está recogido si aparece en su PP.json (aunque sea con items vacío)
const fetched = (id) => !isMuni(id) || !!placeRec(id);
const curFeats = () => (cur && ready(cur) ? provs.get(cur).feats : []);
const provName = (pp) => byId.get(pp)?.f.properties.name ?? '';
const ccaaOf = (pp) => byId.get(pp)?.f.properties.ccaa;
const singleCcaa = (pp) => provinces.filter((f) => f.properties.ccaa === ccaaOf(pp)).length === 1;
function coverage(pp) {
  const c = news.coverage?.[pp];
  if (c) return c;
  const p = provs.get(pp);
  return p?.status === 'ready' ? { total: p.feats.length, fetched: Object.keys(p.data.places).length } : null;
}

/* ---------- Filtros ---------- */
function query(id, o = {}) {
  const cat = o.cat ?? state.cat;
  const hours = o.hours ?? state.hours;
  const since = refNow() - hours * H;
  return (placeRec(id)?.items ?? []).filter((i) =>
    (cat === 'all' || i.cats?.includes(cat)) &&
    (!state.strict || i.confidence === 'alta') &&
    (!state.q || matchQ(i, state.q)) &&
    T(i) >= since);
}
const items = (id) => query(id);
const count = (id) => items(id).length;
// Para España se agregan las provincias sin duplicar noticias asignadas a varias
const placeItems = (id, o) => (id ? query(id, o) : dedupe(provinces.flatMap((f) => query(f.id, o).map((i) => ({ ...i, place: f.properties.name })))));
const periodTxt = () => ({ 24: 'las últimas 24 h', 48: 'las últimas 48 h' })[state.hours] || 'los últimos 7 días';
// La intensidad del mapa usa las últimas 48 h: con 7 días las búsquedas llegan al tope de resultados
const heatH = () => Math.min(state.hours, 48);
const heat = (id) => { const since = refNow() - heatH() * H; return items(id).filter((i) => T(i) >= since).length; };

/* Métrica del mapa y del ranking: últimas 48 h salvo que no haya nada en ese tramo
   (datos viejos o filtros muy estrictos); entonces se usa el recuento del periodo elegido. */
function metric(feats) {
  if (heatH() < state.hours && d3.sum(feats, (f) => heat(f.id)) === 0) {
    return { val: count, label: periodTxt(), short: state.hours === 168 ? '7 días' : `${state.hours} h`, fallback: true };
  }
  return { val: heat, label: `las últimas ${heatH()} h`, short: `${heatH()} h`, fallback: false };
}

/* ---------- Arranque ---------- */
init();

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function init() {
  try {
    if (typeof d3 === 'undefined' || typeof topojson === 'undefined' || !d3.geoConicConformalSpain) {
      throw new Error('No se han podido cargar las librerías del mapa (¿sin conexión?).');
    }
    const [t, n] = await Promise.all([getJSON('data/geo.json'), getJSON('data/news/index.json', { cache: 'no-store' })]);
    if (!n?.places || !n.generatedAt) throw new Error('El archivo de noticias no tiene el formato esperado.');
    topo = t; news = n;
  } catch (err) {
    console.error(err);
    return showError(err);
  }

  provinces = topojson.feature(topo, topo.objects.provinces).features;
  provinces.forEach((f) => byId.set(f.id, { f, level: 'provincia' }));
  const geoms = topo.objects.provinces.geometries;
  topojson.neighbors(geoms).forEach((nb, i) => neighbors.set(geoms[i].id, nb.map((j) => geoms[j].id)));
  buildPlaceTokens();

  $('range').onchange = (e) => { state.hours = +e.target.value; refresh(); };
  $('strict').onchange = (e) => { state.strict = e.target.checked; refresh(); };
  $('share').onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); $('share').textContent = '¡Enlace copiado!'; }
    catch { $('share').textContent = location.href; }
    setTimeout(() => ($('share').textContent = 'Copiar enlace'), 2000);
  };
  // Recarga cada 10 min el índice y las noticias de la provincia abierta
  setInterval(reloadData, RELOAD_MS);
  // Cada minuto se actualiza el "hace X" y el aviso de datos antiguos
  let wasStale = isStale();
  setInterval(() => {
    setUpdated();
    if (isStale() !== wasStale) { wasStale = isStale(); refresh(); }
  }, 60e3);

  setUpdated();
  buildCats();
  buildSearch();
  makeScales();
  buildMap();
  darkMQ.addEventListener('change', () => { makeScales(); buildCats(); recolor(); renderPanel(); });
  window.addEventListener('resize', debounce(onResize, 250));
  window.addEventListener('hashchange', fromHash);
  fromHash(true);
  hideLoader();
}

async function reloadData() {
  let changed = false;
  try {
    const n = await getJSON('data/news/index.json', { cache: 'no-store' });
    if (n?.places && n.generatedAt !== news.generatedAt) { news = n; changed = true; }
  } catch (err) { console.warn('No se pudo recargar el índice de noticias', err); }
  if (cur && ready(cur)) changed = (await refreshProvNews(cur)) || changed;
  if (changed) { buildPlaceTokens(); setUpdated(); refresh(); }
}

/* ---------- Carga bajo demanda de cada provincia ---------- */
async function getProvNews(pp) {
  const r = await fetch(`data/news/${pp}.json`, { cache: 'no-store' });
  if (r.status === 404) return { generatedAt: null, places: {} }; // provincia aún sin archivo: nada recogido
  if (!r.ok) throw new Error(`data/news/${pp}.json: HTTP ${r.status}`);
  const j = await r.json();
  return j?.places ? j : { ...j, places: {} };
}
// Devuelve true si han cambiado las noticias
async function refreshProvNews(pp) {
  const p = provs.get(pp);
  try {
    const d = await getProvNews(pp);
    p.loadedAt = Date.now();
    if (d.generatedAt && d.generatedAt === p.data.generatedAt) return false;
    p.data = d;
    return true;
  } catch (err) { console.warn(`No se pudo recargar data/news/${pp}.json`, err); return false; }
}
function loadProv(pp) {
  let p = provs.get(pp);
  if (p && p.status !== 'error') {
    // Datos en caché de hace más de 10 min: se renuevan en segundo plano
    if (p.status === 'ready' && Date.now() - p.loadedAt > RELOAD_MS) {
      refreshProvNews(pp).then((ch) => ch && cur === pp && (buildPlaceTokens(), refresh()));
    }
    return p;
  }
  p = { status: 'loading' };
  provs.set(pp, p);
  Promise.all([getJSON(`data/geo/${pp}.json`), getProvNews(pp)])
    .then(([t, data]) => {
      const obj = t.objects.municipios;
      const feats = topojson.feature(t, obj).features;
      feats.forEach((f) => byId.set(f.id, { f, level: 'municipio' }));
      topojson.neighbors(obj.geometries).forEach((nb, i) => neighbors.set(obj.geometries[i].id, nb.map((j) => obj.geometries[j].id)));
      Object.assign(p, { status: 'ready', feats, data, loadedAt: Date.now() });
      buildPlaceTokens();
    })
    .catch((err) => { console.error(err); Object.assign(p, { status: 'error', err }); })
    .then(() => onProvLoaded(pp));
  return p;
}
function onProvLoaded(pp) {
  if (cur !== pp) return; // el usuario ya se ha ido a otro sitio
  if (ready(pp)) {
    drawMunis();
    // Enlace a un municipio que no existe: se queda en la provincia
    if (isMuni(state.sel) && !byId.has(state.sel)) { state.sel = pp; history.replaceState(null, '', `#/${pp}`); }
    markSel();
    if (isMuni(state.sel)) zoomTo(byId.get(state.sel).f);
    buildCats();
    recolor();
  }
  renderPanel();
}

function hideLoader() {
  const l = $('loader');
  l.classList.add('done');
  l.setAttribute('aria-busy', 'false');
  setTimeout(() => (l.hidden = true), 400);
}
function showError(err) {
  const l = $('loader');
  l.classList.add('error');
  l.setAttribute('aria-busy', 'false');
  l.innerHTML = `<span class="logo" aria-hidden="true">●</span>
    <p class="loader-title">No hemos podido cargar las noticias</p>
    <p class="loader-sub"></p>
    <button class="retry" type="button">Reintentar</button>`;
  l.querySelector('.loader-sub').textContent = err?.message?.startsWith('No se') || err?.message?.startsWith('El archivo')
    ? err.message : 'Comprueba tu conexión e inténtalo de nuevo en unos minutos.';
  l.querySelector('.retry').onclick = () => location.reload();
  l.querySelector('.retry').focus();
  $('updated').textContent = 'Sin datos';
}

function setUpdated() {
  const total = new Set(Object.values(news.places).flatMap((p) => p.items.map((i) => i.link))).size;
  const d = new Date(news.generatedAt);
  const cov = Object.values(news.coverage || {});
  const covTxt = cov.length ? ` · ${d3.sum(cov, (c) => c.fetched).toLocaleString('es')} de ${d3.sum(cov, (c) => c.total).toLocaleString('es')} municipios recogidos` : '';
  $('updated').textContent = `${total.toLocaleString('es')} noticias de los últimos ${news.days} días · actualizado ${ago(news.generatedAt)} (${d.toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' })})${covTxt}`;
  const stale = $('stale');
  if (isStale()) {
    const h = Math.round(dataAgeH());
    stale.hidden = false;
    stale.textContent = `Atención: los datos tienen ${h >= 48 ? `${Math.round(h / 24)} días` : `${h} horas`} y la recogida automática podría estar parada. `
      + 'Los periodos se cuentan desde la última actualización.';
  } else stale.hidden = true;
}
function refresh() { state.shown = PAGE; buildCats(); recolor(); renderPanel(); }

/* ---------- Texto, temas y medios ---------- */
const normTxt = (t) => (t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const splitWords = (t) => normTxt(t).split(/[^a-z0-9ñ]+/).filter(Boolean);
// Google Noticias añade " - Medio" al final del titular: se quita para mostrar y para contar palabras
function displayTitle(i) {
  const suf = i.source ? ` - ${i.source}` : null;
  return suf && i.title.endsWith(suf) && i.title.length > suf.length + 10 ? i.title.slice(0, -suf.length) : i.title;
}
// Forma con tildes de cada palabra normalizada, para mostrar los temas bien escritos ("niños", no "ninos")
const PRETTY = new Map();
function tokens(i) {
  if (i._tok) return i._tok;
  const t = displayTitle(i);
  const tok = splitWords(t);
  const orig = t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (orig.length === tok.length) tok.forEach((w, k) => w !== orig[k] && PRETTY.set(w, orig[k]));
  return (i._tok = tok);
}
const pretty = (k) => k.split(' ').map((w) => PRETTY.get(w) ?? w).join(' ');
const matchQ = (i, q) => (i._joined ??= ` ${tokens(i).join(' ')} `).includes(` ${q} `);

// Palabras gramaticales: nunca forman tema ni bigrama
const FUNC = new Set(('de la el en y a o u e ni los las del al lo le les se su sus un una unos unas con para por como mas pero ya '
  + 'este esta estos estas ese esa esos esas eso esto ha han he hay son es ser fue era sera seran sido estar estan sobre entre tras '
  + 'desde hasta sin ante contra durante segun hacia todo toda todos todas cuando donde quien quienes que cual cuales muy tambien '
  + 'asi mismo misma otro otra otros otras porque pues tan tanto cada nos mi tu sin the and of vs via aqui alli solo mucho mucha ver dice dicen').split(' '));
// Palabras genéricas, de calendario, verbos de titular y deporte suelto: no son tema por sí solas, pero sí dentro de un bigrama
const GENERIC = new Set(('madrid comunidad ayuntamiento ayuntamientos municipio municipios municipal municipales ciudad ciudades pueblo pueblos '
  + 'vecinos vecino vecinas vecinal provincia provincial capital region espana espanol espanola local locales nacional '
  + 'nuevo nueva nuevos nuevas gran grandes primera primer primero primeros segunda segundo tercera tercer ultima ultimo ultimas ultimos '
  + 'dos tres cuatro cinco seis siete ocho nueve diez cien mil millones millon euros personas gente '
  + 'dia dias ano anos mes meses semana semanas hora horas hoy ayer manana tarde noche fin vez veces parte casi '
  + 'lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre '
  + 'hace hacer antes despues abre abren cierra cierran celebra celebran presenta presentan llega llegan vuelve vuelven gana ganan pone '
  + 'tiene tienen puede pueden sigue siguen deja dejan busca quiere anuncia aprueba recibe recibe convierte acoge reune organiza ofrece '
  + 'directo claves sabemos todo saber horario horarios programa programacion actividades evento eventos agenda planes '
  + 'centro centros calle zona lugar lugares casa historia vida mejor mejores mayor menor tipo forma caso tiempo plaza once vez posible tenemos tienen hemos inicia comienza arranca '
  + 'real copa liga laliga jornada partido partidos futbol equipo equipos victoria derrota empate gol goles resultado resultados clasificacion '
  + 'resumen alineacion alineaciones previa cronica sports deportes '
  + 'diario periodico digital cadena prensa press noticias noticia informacion radio television video videos fotos foto imagenes online canal directo').split(' '));
const isNum = (w) => /^\d+$/.test(w);

function buildPlaceTokens() {
  placeTokens = new Set();
  const loaded = [...provs.values()].filter((p) => p.status === 'ready').flatMap((p) => p.feats.map((f) => f.properties.name));
  const names = [...Object.values(news.places).map((p) => p.name), ...(provinces || []).map((f) => f.properties.name), ...loaded, ...Object.values(CCAA), 'Canarias Baleares Canaria Balear Euskadi Catalunya Galiza'];
  for (const n of names) splitWords(n).forEach((w) => w.length > 3 && !FUNC.has(w) && placeTokens.add(w));
}

// Los temas de España recorren miles de titulares: se guardan los últimos cálculos por lista
const topicsMemo = new Map();
function topics(list, exclude) {
  const key = `${list.length}|${list[0]?.link}|${list.at(-1)?.link}|${exclude}|${placeTokens.size}|${news.generatedAt}`;
  if (!topicsMemo.has(key)) {
    if (topicsMemo.size > 30) topicsMemo.delete(topicsMemo.keys().next().value);
    topicsMemo.set(key, computeTopics(list, exclude));
  }
  return topicsMemo.get(key);
}
function computeTopics(list, exclude) {
  const ex = new Set(splitWords(exclude));
  const okPart = (w, src) => w.length > 2 && !FUNC.has(w) && !isNum(w) && !placeTokens.has(w) && !ex.has(w) && !src.has(w);
  const uni = new Map(), bi = new Map();
  const add = (m, k, s) => { const e = m.get(k) ?? m.set(k, { n: 0, src: new Set() }).get(k); e.n++; e.src.add(s); };
  for (const i of dedupe(list)) {
    const toks = tokens(i);
    const src = new Set(splitWords(i.source));
    const u = new Set(), b = new Set();
    toks.forEach((w, k) => {
      if (w.length > 3 && okPart(w, src) && !GENERIC.has(w)) u.add(w);
      const w2 = toks[k + 1];
      // Bigrama: dos palabras seguidas, con al menos una que no sea genérica ("plan general", "elecciones generales")
      if (w2 && okPart(w, src) && okPart(w2, src) && !(GENERIC.has(w) && GENERIC.has(w2))) b.add(`${w} ${w2}`);
    });
    const s = i.source || '?';
    u.forEach((w) => add(uni, w, s));
    b.forEach((w) => add(bi, w, s));
  }
  // Se exige que el tema aparezca en al menos dos medios distintos (evita la repetición de un solo medio)
  const bigrams = [...bi].filter(([, e]) => e.n >= 3 && e.src.size >= 2);
  const hidden = new Set();
  for (const [k, e] of bigrams) for (const w of k.split(' ')) if ((uni.get(w)?.n ?? 0) <= e.n * 1.6) hidden.add(w);
  const unigrams = [...uni].filter(([w, e]) => e.n >= 2 && e.src.size >= 2 && !hidden.has(w));
  // Los bigramas valen el doble (son más informativos); si dos se solapan ("isabel diaz" / "diaz ayuso") queda el más frecuente
  const used = new Set();
  return [...bigrams.map(([k, e]) => [k, e.n, e.n * 2]), ...unigrams.map(([k, e]) => [k, e.n, e.n])]
    .sort((a, b) => b[2] - a[2] || b[1] - a[1])
    .filter(([k]) => { const ws = k.split(' '); if (ws.length > 1 && ws.some((w) => used.has(w))) return false; if (ws.length > 1) ws.forEach((w) => used.add(w)); return true; })
    .slice(0, 12).map(([k, n]) => [k, n]);
}
function topicsBlock(list, placeName) {
  const frag = document.createDocumentFragment();
  const t = topics(list, placeName);
  if (!t.length && !state.q) return frag;
  frag.append(sectionTitle('Temas del momento'));
  const box = document.createElement('div');
  box.className = 'topics';
  if (state.q) {
    const b = button('topic on', `✕ «${pretty(state.q)}»`, () => { state.q = null; refresh(); });
    b.setAttribute('aria-label', `Quitar el filtro por «${pretty(state.q)}»`);
    box.append(b);
  }
  for (const [w, n] of t) {
    if (w === state.q) continue;
    const b = button('topic', '', () => { state.q = w; refresh(); });
    b.append(txt(pretty(w)), ' ', Object.assign(document.createElement('small'), { textContent: n }));
    b.setAttribute('aria-label', `Filtrar por «${pretty(w)}» (${n} noticias)`);
    box.append(b);
  }
  frag.append(box);
  return frag;
}
function sourcesBlock(list) {
  const frag = document.createDocumentFragment();
  const c = d3.rollups(list, (v) => v.length, (i) => i.source || '—').sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (c.length < 2) return frag;
  frag.append(sectionTitle('Medios que más publican'));
  const p = document.createElement('p');
  p.className = 'sources';
  p.textContent = c.map(([n, v]) => `${n} (${v})`).join(' · ');
  frag.append(p);
  return frag;
}

/* ---------- Categorías ---------- */
function buildCats() {
  // Recuento de lo visible: todas las provincias más los municipios de la provincia abierta
  const ids = [...Object.keys(news.places), ...(cur && ready(cur) ? Object.keys(provs.get(cur).data.places) : [])];
  const all = dedupe(ids.flatMap((id) => query(id, { cat: 'all' })));
  const nav = $('cats');
  nav.innerHTML = '';
  for (const [key, c] of Object.entries(CATS)) {
    const n = key === 'all' ? all.length : all.filter((i) => i.cats?.includes(key)).length;
    const b = button('cat', '', () => setCat(key));
    b.setAttribute('aria-pressed', key === state.cat);
    if (key !== 'all') b.append(Object.assign(document.createElement('span'), { className: 'dot', style: `background:${catColor(key)}` }));
    b.append(c.label, ' ', Object.assign(document.createElement('span'), { className: 'n', textContent: n.toLocaleString('es') }));
    nav.append(b);
  }
}
function setCat(key) {
  state.cat = key;
  state.shown = PAGE;
  $('cats').querySelectorAll('.cat').forEach((x, k) => x.setAttribute('aria-pressed', Object.keys(CATS)[k] === key));
  recolor();
  renderPanel();
}

/* ---------- Buscador ---------- */
/* Índice de 8.000+ lugares (data/places-index.json): se descarga al enfocar el buscador por primera vez.
   El filtrado es propio (sin acentos, máximo 50 sugerencias): un datalist con tantas opciones va lento. */
const SUGG_MAX = 50;
let searchIdx = null, searchLoad = null;
const placeEntry = (id, name) => {
  const muni = isMuni(id);
  return { id, name, n: normTxt(name), muni, where: muni ? `municipio, ${provName(provOf(id))}` : 'provincia' };
};
function loadSearchIndex() {
  searchLoad ??= getJSON('data/places-index.json')
    .then((arr) => { searchIdx = arr.filter(([id]) => byId.has(provOf(id))).map(([id, name]) => placeEntry(id, name)); })
    .catch((err) => { console.warn('No se pudo cargar el índice de lugares', err); searchLoad = null; });
  return searchLoad;
}
function searchPlaces(q) {
  const nq = normTxt(q).trim();
  if (!nq) return [];
  // Mientras llega el índice completo se busca entre las provincias
  const pool = searchIdx ?? provinces.map((f) => placeEntry(f.id, f.properties.name));
  const out = [];
  for (const e of pool) {
    const k = e.n.indexOf(nq);
    if (k < 0) continue;
    // Coincidencia exacta, al principio, al principio de una palabra o en medio
    const score = e.n === nq ? 0 : k === 0 ? 1 : /[\s/(\-'’]/.test(e.n[k - 1]) ? 2 : 3;
    out.push([score, e]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1].muni - b[1].muni || a[1].n.length - b[1].n.length || a[1].n.localeCompare(b[1].n, 'es'))
    .slice(0, SUGG_MAX).map(([, e]) => e);
}
function buildSearch() {
  const input = $('search');
  const ul = $('sugg');
  let results = [], active = -1;
  const close = () => { ul.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); active = -1; };
  const setActive = (k) => {
    active = k;
    [...ul.children].forEach((li, j) => li.setAttribute('aria-selected', j === k));
    if (k >= 0) { input.setAttribute('aria-activedescendant', `sugg-${k}`); ul.children[k]?.scrollIntoView({ block: 'nearest' }); }
    else input.removeAttribute('aria-activedescendant');
  };
  const choose = (e) => { if (!e) return; close(); input.value = ''; input.blur(); select(e.id, { reveal: true }); };
  const render = () => {
    results = searchPlaces(input.value);
    ul.innerHTML = '';
    if (!input.value.trim()) return close();
    if (!results.length) {
      ul.append(Object.assign(document.createElement('li'), { className: 'sugg-empty', textContent: searchIdx ? 'Ningún lugar coincide' : 'Cargando municipios…' }));
    }
    results.forEach((e, k) => {
      const li = document.createElement('li');
      li.id = `sugg-${k}`;
      li.setAttribute('role', 'option');
      li.append(txt(e.name), ' ', Object.assign(document.createElement('small'), { textContent: `(${e.where})` }));
      li.onmousedown = (ev) => ev.preventDefault(); // que el campo no pierda el foco antes del clic
      li.onclick = () => choose(e);
      ul.append(li);
    });
    ul.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    setActive(results.length ? 0 : -1);
  };
  input.addEventListener('focus', () => { loadSearchIndex().then(() => document.activeElement === input && input.value && render()); });
  input.addEventListener('input', render);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (ul.hidden) { render(); return; }
      ev.preventDefault();
      const n = results.length;
      if (n) setActive((active + (ev.key === 'ArrowDown' ? 1 : -1) + n) % n);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      choose(results[active] ?? results[0]);
    } else if (ev.key === 'Escape') {
      if (!ul.hidden) { ev.preventDefault(); close(); } else input.value = '';
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
}

/* ---------- Mapa ---------- */
function makeScales() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  provScale = d3.scaleSequentialSqrt(d3.interpolateRgb(v('--heat-lo'), v('--heat-hi')));
  muniScale = d3.scaleSequentialSqrt(d3.interpolateRgb(v('--heat-lo-2'), v('--heat-hi')));
}

function buildMap() {
  svg = d3.select('#map');
  svg.selectAll('*').remove();
  svg.on('.zoom', null);
  const box = svg.node().getBoundingClientRect();
  width = box.width; height = box.height;
  lastSize = [window.innerWidth, window.innerHeight];
  svg.attr('viewBox', [0, 0, width, height]);

  // En móvil la leyenda va arriba: se reserva su hueco para que no tape el mapa
  const narrow = narrowMQ.matches;
  const m = width < 500 ? 8 : 20;
  const projection = d3.geoConicConformalSpain().fitExtent([[m, narrow ? 62 : m + 10], [width - m, height - (narrow ? 50 : m)]], { type: 'FeatureCollection', features: provinces });
  path = d3.geoPath(projection);
  g = svg.append('g');

  g.append('g').attr('class', 'provs').selectAll('path').data(provinces).join('path')
    .attr('class', 'prov').attr('d', path).attr('data-id', (d) => d.id)
    .on('click', (e, d) => { e.stopPropagation(); select(d.id); })
    .on('mousemove', showTip).on('mouseleave', hideTip);

  g.append('path').datum(topojson.mesh(topo, topo.objects.regions, (a, b) => a !== b)).attr('class', 'region-border').attr('d', path);
  g.append('path').datum(topojson.mesh(topo, topo.objects.regions, (a, b) => a === b)).attr('class', 'region-border').attr('d', path);
  g.append('path').attr('class', 'canary-border').attr('d', projection.getCompositionBorders());

  // Trama para municipios aún no recogidos; su tamaño se ajusta al zoom para que no engorde al acercarse
  const pat = svg.append('defs').append('pattern').attr('id', 'unfetched').attr('patternUnits', 'userSpaceOnUse')
    .attr('width', 6).attr('height', 6).attr('patternTransform', 'rotate(45)');
  pat.append('rect').attr('class', 'hatch-bg').attr('width', '100%').attr('height', '100%');
  pat.append('line').attr('class', 'hatch-line').attr('x1', 0).attr('y1', 0).attr('x2', 0).attr('y2', 6);

  // Capa de municipios de la provincia abierta (se rellena en drawMunis)
  mg = g.append('g').attr('class', 'munis off');
  mg.append('g').attr('class', 'mpaths');
  mg.append('g').attr('class', 'labels');
  lastK = 0;

  zoom = d3.zoom().scaleExtent([1, 60]).translateExtent([[-width, -height], [2 * width, 2 * height]])
    .on('zoom', ({ transform }) => {
      g.attr('transform', transform);
      if (transform.k !== lastK) { lastK = transform.k; updateScaleDeps(transform.k); }
    });
  svg.call(zoom).on('dblclick.zoom', null);
  svg.on('click', () => select(null));

  $('zin').onclick = () => svg.transition().duration(300).call(zoom.scaleBy, 1.6);
  $('zout').onclick = () => svg.transition().duration(300).call(zoom.scaleBy, 1 / 1.6);
  $('zreset').onclick = () => select(null);

  // Se restaura el estado de la provincia abierta (tras un cambio de tamaño)
  d3.select('#map').classed('focus', !!cur);
  d3.selectAll('.prov').classed('open', (d) => d.id === cur);
  if (cur && ready(cur)) drawMunis();
  recolor();
}

// Todo lo que depende de la escala del zoom: tamaño de rótulos, cuáles caben y la trama de "no recogido"
function updateScaleDeps(k) {
  const s = 6 / k;
  svg.select('#unfetched').attr('width', s).attr('height', s)
    .select('line').attr('y2', s).style('stroke-width', `${(s * 0.35).toFixed(4)}px`);
  // Solo se rotulan los municipios que tienen sitio a este nivel de zoom, de mayor a menor y sin solaparse
  const placed = [], show = new Set();
  for (const d of curFeats().length ? labelOrder : []) {
    if (d.area * k * k <= 1600) break;
    const [cx, cy] = d.c, w = d.properties.name.length * 3.3 + 4, h = 8;
    const x = cx * k, y = cy * k;
    if (placed.some((b) => Math.abs(b[0] - x) < b[2] + w && Math.abs(b[1] - y) < h * 2)) continue;
    placed.push([x, y, w]);
    show.add(d.id);
  }
  mg.selectAll('.muni-label').style('font-size', `${11 / k}px`).style('stroke-width', `${3 / k}px`)
    .style('display', (d) => (show.has(d.id) ? null : 'none'));
}
let labelOrder = [];

function drawMunis() {
  const feats = provs.get(cur).feats;
  feats.forEach((f) => { f.area = path.area(f); f.c = path.centroid(f); });
  labelOrder = [...feats].sort((a, b) => b.area - a.area);
  mg.select('.mpaths').selectAll('path').data(feats, (d) => d.id).join('path')
    .attr('class', 'muni').attr('d', path).attr('data-id', (d) => d.id)
    .on('click', (e, d) => { e.stopPropagation(); select(d.id); })
    .on('mousemove', showTip).on('mouseleave', hideTip);
  mg.select('.labels').selectAll('text').data(feats, (d) => d.id).join('text')
    .attr('class', 'muni-label').attr('transform', (d) => `translate(${d.c})`).text((d) => d.properties.name);
  mg.classed('off', false);
  updateScaleDeps(d3.zoomTransform(svg.node()).k);
  markSel();
}

// Abre (o cierra, con null) una provincia: atenúa las demás y muestra sus municipios, cargándolos si hace falta
function openProvince(pp) {
  if (pp === cur) return false;
  cur = pp;
  d3.select('#map').classed('focus', !!pp);
  d3.selectAll('.prov').classed('open', (d) => d.id === pp);
  if (!pp) { mg.classed('off', true); return true; }
  const p = loadProv(pp);
  if (p.status === 'ready') drawMunis();
  else {
    mg.classed('off', true);
    mg.selectAll('.mpaths path, .labels text').remove();
  }
  return true;
}
const markSel = () => d3.selectAll('.prov, .muni').classed('sel', (d) => d.id === state.sel);

// En móvil la barra del navegador cambia la altura al hacer scroll: solo se redibuja si cambia el ancho
function onResize() {
  const [w, h] = lastSize;
  if (window.innerWidth === w && (narrowMQ.matches || Math.abs(window.innerHeight - h) < 60)) return;
  buildMap();
  markSel();
  const f = state.sel ? (byId.get(state.sel) ?? byId.get(provOf(state.sel))).f : null;
  if (f) zoomTo(f, 0);
}

function recolor() {
  const munis = curFeats();
  state.mP = metric(provinces);
  state.mM = metric(munis);
  const pv = state.mP.val, mv = state.mM.val;
  provScale.domain([0, d3.max(provinces, (f) => pv(f.id)) || 1]);
  muniScale.domain([0, d3.max(munis, (f) => (fetched(f.id) ? mv(f.id) : 0)) || 1]);
  d3.selectAll('.prov').attr('fill', (d) => { const v = pv(d.id); return v ? provScale(v) : 'var(--empty)'; });
  d3.selectAll('.muni').attr('fill', (d) => {
    if (!fetched(d.id)) return 'url(#unfetched)';
    const v = mv(d.id);
    return v ? muniScale(v) : 'var(--empty)';
  });
  renderLegend();
}

const muniView = () => !!cur && ready(cur);
function renderLegend() {
  const mv = muniView();
  const scale = mv ? muniScale : provScale;
  const m = mv ? state.mM : state.mP;
  const [, max] = scale.domain();
  const stops = d3.range(0, 1.01, 0.25).map((t) => scale(t * t * max)).join(',');
  const pending = mv && curFeats().some((f) => !fetched(f.id));
  const anyFetched = mv && curFeats().some((f) => fetched(f.id));
  $('legend').innerHTML = `<span class="legend-title"></span>
    ${!mv || anyFetched ? `<div class="bar" style="background:linear-gradient(90deg,${stops})"></div>
    <div class="ends"><span>0</span><span>${max.toLocaleString('es')}</span></div>` : ''}
    ${mv ? `<div class="keys"><span class="key"><i class="sw sw-empty"></i>Sin noticias</span>${pending ? '<span class="key"><i class="sw sw-pending"></i>Aún no recogido</span>' : ''}</div>` : ''}
    ${m.fallback && (!mv || anyFetched) ? `<div class="legend-note">Sin noticias en las últimas ${heatH()} h: se muestra el periodo completo</div>` : ''}`;
  $('legend').firstChild.textContent = mv && !anyFetched ? `Municipios de ${provName(cur)}`
    : `Noticias en ${m.label}, por ${mv ? 'municipio' : 'provincia'}${state.cat === 'all' ? '' : ` · ${CATS[state.cat].label}`}`;
}

function zoomTo(f, duration = 750) {
  if (!f) return svg.transition().duration(700).call(zoom.transform, d3.zoomIdentity);
  const [[x0, y0], [x1, y1]] = path.bounds(f);
  const pad = window.innerWidth < 860 ? 0.8 : 0.85;
  let k = Math.min(60, pad / Math.max((x1 - x0) / width, (y1 - y0) / height));
  // Un municipio pequeño no debe acercarse tanto que se pierda el contexto
  if (isMuni(f.id)) k = Math.min(k, 22);
  const t = d3.zoomIdentity.translate(width / 2, height / 2).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
  svg.transition().duration(duration).call(zoom.transform, t);
}

function showTip(e, d) {
  if (e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) return;
  const tip = $('tip');
  const wrap = $('map').parentNode;
  const [x, y] = d3.pointer(e, wrap);
  const m = isMuni(d.id) ? state.mM : state.mP;
  const n = count(d.id);
  tip.innerHTML = '<b></b><span></span>';
  tip.firstChild.textContent = d.properties.name;
  tip.lastChild.textContent = !fetched(d.id) ? ' · noticias aún sin recoger' : m.fallback || state.hours <= 48
    ? ` · ${n} ${n === 1 ? 'noticia' : 'noticias'} en ${periodTxt()}`
    : ` · ${heat(d.id)} en ${heatH()} h · ${n} en ${periodTxt()}`;
  tip.hidden = false;
  // Se mantiene dentro del mapa: se desplaza en horizontal y pasa debajo del cursor si no cabe encima
  const tw = tip.offsetWidth, th = tip.offsetHeight, W = wrap.clientWidth;
  tip.style.left = `${Math.max(tw / 2 + 8, Math.min(W - tw / 2 - 8, x))}px`;
  tip.style.top = `${y}px`;
  tip.classList.toggle('below', y < th + 20);
}
function hideTip() { $('tip').hidden = true; }

/* ---------- Selección y panel ---------- */
function select(id, { reveal = false } = {}) {
  const target = id ? `#/${id}` : '#/';
  if (location.hash !== target) history.pushState(null, '', target);
  apply(id, false, reveal);
}
// Valen #/PP (provincia) y #/MMMMM (municipio de cualquier provincia, aunque aún no esté cargada)
const validId = (id) => !!id && ((/^\d{2}$/.test(id) && byId.has(id)) || (/^\d{5}$/.test(id) && byId.has(provOf(id))));
function fromHash(initial) {
  let id = location.hash.replace(/^#\/?/, '') || null;
  if (!validId(id)) id = null;
  // Municipio inexistente en una provincia ya cargada: se queda en la provincia
  else if (isMuni(id) && ready(provOf(id)) && !byId.has(id)) { id = provOf(id); history.replaceState(null, '', `#/${id}`); }
  apply(id, initial === true);
}
function apply(id, instant, reveal) {
  const qChanged = id !== state.sel && state.q;
  if (id !== state.sel) state.q = null;
  state.sel = id;
  state.shown = PAGE;
  hideTip();
  // Abre la provincia del lugar (y carga sus municipios si es la primera vez)
  const provChanged = openProvince(id ? provOf(id) : null);
  markSel();
  // Si el municipio aún no está cargado se acerca a su provincia; al llegar los datos se ajusta
  const f = id ? (byId.get(id) ?? byId.get(provOf(id))).f : null;
  if (instant && !f) { /* vista inicial */ } else zoomTo(f);
  $('share').hidden = !id;
  if (qChanged || provChanged) { buildCats(); recolor(); } else renderLegend();
  renderPanel();
  $('panel').scrollTop = 0;
  // En móvil el panel va debajo del mapa: si la selección viene del panel o del buscador, se lleva a la vista
  if (reveal && narrowMQ.matches) $('panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function crumbs(list) {
  const ol = $('crumbs');
  ol.innerHTML = '';
  list.forEach(([label, id], i) => {
    const li = document.createElement('li');
    // id undefined: nivel sin vista propia (comunidad autónoma), solo texto
    if (id === undefined) li.textContent = label;
    else if (i < list.length - 1) li.append(button('', label, () => select(id, { reveal: true })));
    else { li.textContent = label; li.setAttribute('aria-current', 'page'); }
    ol.append(li);
  });
}

function renderPanel() {
  const id = state.sel;
  const body = $('place-body');
  body.innerHTML = '';
  const catTxt = state.cat === 'all' ? '' : ` de ${CATS[state.cat].label.toLowerCase()}`;

  if (!id) {
    crumbs([['España', null]]);
    $('place-name').textContent = 'España';
    const latest = placeItems(null);
    $('place-meta').textContent = `${latest.length.toLocaleString('es')} noticias${catTxt} en las 52 provincias · ${periodTxt()}`;
    body.append(summaryBlock(null));
    body.append(ranking(`Provincias más activas · ${state.mP.label}`, rankRows(provinces, state.mP.val).filter(([, v]) => v > 0).slice(0, 10)));
    body.append(topicsBlock(latest));
    body.append(newsList('Lo último en España', latest, { withPlace: true }));
    return;
  }

  const pp = provOf(id);
  const pName = provName(pp);
  // España › Comunidad autónoma › Provincia (las comunidades de una sola provincia no se repiten)
  const trail = [['España', null], ...(singleCcaa(pp) ? [] : [[CCAA[ccaaOf(pp)], undefined]]), [pName, pp]];
  const p = provs.get(pp);

  if (!isMuni(id)) {
    const list = items(id);
    const ccaa = CCAA[ccaaOf(pp)];
    crumbs(trail);
    $('place-name').textContent = pName;
    $('place-meta').textContent = `${singleCcaa(pp) ? (ccaa === pName ? 'Provincia y comunidad autónoma' : ccaa) : `Provincia · ${ccaa}`} · ${list.length} noticias${catTxt} en ${periodTxt()}`;
    body.append(summaryBlock(id));
    body.append(coverageBlock(pp));
    if (p?.status === 'ready') {
      const rows = rankRows(p.feats.filter((f) => fetched(f.id)), state.mM.val).filter(([, v]) => v > 0).slice(0, 10);
      if (rows.length || coverage(pp)?.fetched) body.append(ranking(`Municipios más activos · ${state.mM.label}`, rows));
    } else body.append(provStatusBlock(pp));
    body.append(topicsBlock(list, pName));
    body.append(newsList(`Noticias de toda la provincia`, list));
    body.append(sourcesBlock(list));
    body.append(neighborsBlock(id, 'Provincias vecinas'));
    return;
  }

  // Municipio cuya provincia aún se está cargando (enlace directo o buscador)
  if (!byId.has(id)) {
    crumbs([...trail, ['…', id]]);
    $('place-name').textContent = searchIdx?.find((e) => e.id === id)?.name ?? 'Cargando municipio…';
    $('place-meta').textContent = `Municipio · ${pName}`;
    body.append(provStatusBlock(pp));
    return;
  }

  const name = byId.get(id).f.properties.name;
  const list = items(id);
  crumbs([...trail, [name, id]]);
  $('place-name').textContent = name;
  const backup = (title, n) => {
    const others = items(pp).filter((i) => !list.some((x) => x.link === i.link)).sort((a, b) => T(b) - T(a)).slice(0, n);
    return newsList(title, others, { group: false, sortable: false, paginate: false });
  };

  if (!fetched(id)) {
    $('place-meta').textContent = `Municipio · ${pName}`;
    const box = document.createElement('div');
    box.className = 'pending';
    box.append(Object.assign(document.createElement('i'), { className: 'sw sw-pending', ariaHidden: 'true' }),
      txt('Aún no hemos recogido noticias de este municipio; la cobertura de España se completa en unas horas.'));
    body.append(box);
    body.append(backup(`Mientras tanto, en la provincia de ${pName}`, 10));
    body.append(neighborsBlock(id, 'Municipios cercanos'));
    return;
  }

  const high = list.filter((i) => i.confidence === 'alta').length;
  $('place-meta').textContent = `Municipio · ${pName} · ${list.length} noticias${catTxt} en ${periodTxt()} · ${high} lo nombran en el titular`;
  body.append(summaryBlock(id));
  body.append(topicsBlock(list, name));
  body.append(newsList('Últimas noticias', list));
  body.append(sourcesBlock(list));
  body.append(neighborsBlock(id, 'Municipios cercanos'));
  if (list.length < 3) body.append(backup(`Mientras tanto, en la provincia de ${pName}`, 5));
}

// Estado de carga de los municipios de una provincia (cargando / error con reintento)
function provStatusBlock(pp) {
  const p = provs.get(pp);
  const box = document.createElement('div');
  if (p?.status === 'error') {
    box.className = 'load-state error';
    box.append(txt(`No hemos podido cargar los municipios de ${provName(pp)}.`), ' ',
      button('retry-inline', 'Reintentar', () => { loadProv(pp); renderPanel(); }));
  } else {
    box.className = 'load-state';
    box.setAttribute('role', 'status');
    box.append(Object.assign(document.createElement('span'), { className: 'spinner', ariaHidden: 'true' }), txt(`Cargando los municipios de ${provName(pp)}…`));
  }
  return box;
}

// "Cobertura: X de Y municipios" con barra de progreso
function coverageBlock(pp) {
  const frag = document.createDocumentFragment();
  const c = coverage(pp);
  if (!c?.total) return frag;
  const box = document.createElement('div');
  box.className = 'coverage';
  const pct = Math.round((c.fetched / c.total) * 100);
  const t = document.createElement('p');
  t.append(Object.assign(document.createElement('b'), { textContent: 'Cobertura: ' }),
    `${c.fetched.toLocaleString('es')} de ${c.total.toLocaleString('es')} municipios`);
  const bar = document.createElement('div');
  bar.className = 'cov-bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', 0); bar.setAttribute('aria-valuemax', 100); bar.setAttribute('aria-valuenow', pct);
  bar.setAttribute('aria-label', 'Municipios con noticias recogidas');
  bar.append(Object.assign(document.createElement('i'), { style: `width:${pct}%` }));
  box.append(t, bar);
  if (c.fetched < c.total) {
    box.append(Object.assign(document.createElement('small'), {
      textContent: c.fetched ? 'El resto se recoge por turnos; la cobertura de España se completa en unas horas.'
        : 'Aún no hemos recogido sus municipios; la cobertura de España se completa en unas horas.',
    }));
  }
  frag.append(box);
  return frag;
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((i) => (seen.has(i.link) ? false : seen.add(i.link)));
}

/* ---------- Ficha: resumen, tendencia y temas ---------- */
function summaryBlock(id) {
  const frag = document.createDocumentFragment();
  const list = placeItems(id);
  const wide = placeItems(id, { hours: Infinity }); // toda la ventana de datos, con los demás filtros
  const box = document.createElement('section');
  box.className = 'summary';
  box.setAttribute('aria-label', 'Resumen');

  // Cifras
  const stats = document.createElement('div');
  stats.className = 'stats';
  stats.append(stat(list.length.toLocaleString('es'), list.length === 1 ? 'noticia' : 'noticias', `en ${periodTxt()}`));
  if (id && list.length) {
    const pct = Math.round((list.filter((i) => i.confidence === 'alta').length / list.length) * 100);
    stats.append(stat(`${pct} %`, 'lo nombran', 'en el titular'));
  } else if (!id) {
    stats.append(stat(new Set(list.map((i) => i.source)).size.toLocaleString('es'), 'medios', 'distintos'));
  }
  stats.append(trendStat(wide));
  box.append(stats);

  // Actividad por día
  box.append(spark(wide));

  // Reparto por categorías (sin el filtro de categoría, para ver el conjunto)
  const mix = placeItems(id, { cat: 'all' });
  const counts = Object.keys(CATS).filter((k) => k !== 'all')
    .map((k) => [k, mix.filter((i) => i.cats?.includes(k)).length]).filter(([, n]) => n > 0).sort((a, b) => (a[0] === 'general') - (b[0] === 'general') || b[1] - a[1]);
  const total = d3.sum(counts, (d) => d[1]);
  if (total) {
    const h = document.createElement('div');
    h.className = 'mini-title';
    h.textContent = 'De qué se habla';
    const bar = document.createElement('div');
    bar.className = 'stack';
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `Reparto por temas: ${counts.map(([k, n]) => `${CATS[k].label} ${Math.round((n / total) * 100)} %`).join(', ')}`);
    const chips = document.createElement('div');
    chips.className = 'mix';
    for (const [k, n] of counts) {
      const pct = (n / total) * 100;
      const seg = document.createElement('span');
      seg.style.width = `${pct}%`;
      seg.style.background = catColor(k);
      seg.title = `${CATS[k].label}: ${Math.round(pct)} %`;
      bar.append(seg);
      const on = state.cat === k;
      const c = button('mix-chip', '', () => setCat(on ? 'all' : k));
      c.setAttribute('aria-pressed', on);
      c.setAttribute('aria-label', `${CATS[k].label}: ${pct < 1 ? 'menos del 1' : Math.round(pct)} % (${n} noticias). ${on ? 'Quitar filtro' : 'Filtrar'}`);
      c.append(Object.assign(document.createElement('span'), { className: 'dot', style: `background:${catColor(k)}` }),
        CATS[k].label, ' ', Object.assign(document.createElement('b'), { textContent: pct < 1 ? '<1 %' : `${Math.round(pct)} %` }));
      chips.append(c);
    }
    box.append(h, bar, chips);
  }
  frag.append(box);
  return frag;
}

function stat(big, label, sub) {
  const d = document.createElement('div');
  d.className = 'stat';
  d.append(Object.assign(document.createElement('b'), { textContent: big }), Object.assign(document.createElement('span'), { textContent: `${label} ${sub}` }));
  return d;
}

// Tendencia: últimas 24 h frente a las 24 h anteriores (siempre calculable con 2+ días de datos)
function trendStat(wide) {
  const now = refNow();
  const c1 = wide.filter((i) => T(i) >= now - 24 * H).length;
  const c0 = wide.filter((i) => T(i) >= now - 48 * H && T(i) < now - 24 * H).length;
  const d = document.createElement('div');
  d.className = 'stat trend';
  let big, cls = 'flat', label;
  if (c0 + c1 < 4) { big = '—'; label = 'pocas noticias para ver tendencia'; }
  else if (!c0) { big = '↑ nuevo'; cls = 'up'; label = `${c1} en 24 h, 0 el día anterior`; }
  else {
    const pct = Math.round(((c1 - c0) / c0) * 100);
    if (Math.abs(pct) < 10) big = '≈ estable';
    else { big = pct > 300 ? '↑ +300 %' : `${pct > 0 ? '↑' : '↓'} ${Math.abs(pct)} %`; cls = pct > 0 ? 'up' : 'down'; }
    label = `24 h: ${c1} frente a ${c0} el día anterior`;
  }
  d.classList.add(cls);
  d.append(Object.assign(document.createElement('b'), { textContent: big }), Object.assign(document.createElement('span'), { textContent: label }));
  d.title = 'Noticias de las últimas 24 h comparadas con las 24 h anteriores';
  return d;
}

function spark(wide) {
  const wrap = document.createElement('div');
  wrap.className = 'spark';
  const end = new Date(refNow()); end.setHours(0, 0, 0, 0);
  const days = d3.range(Math.min(news.days, 7) - 1, -1, -1).map((k) => { const d = new Date(end); d.setDate(d.getDate() - k); return d; });
  const since = refNow() - state.hours * H;
  const counts = days.map((d) => {
    const a = +d, b = a + 864e5;
    return { d, n: wide.filter((i) => T(i) >= a && T(i) < b).length, inPeriod: b > since };
  });
  const max = d3.max(counts, (c) => c.n) || 1;
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', `Noticias por día: ${counts.map((c) => `${dayLabel(+c.d)} ${c.n}`).join(', ')}`);
  for (const c of counts) {
    const col = document.createElement('div');
    col.className = `col${c.inPeriod ? ' in' : ''}`;
    col.title = `${dayLabel(+c.d)}: ${c.n} ${c.n === 1 ? 'noticia' : 'noticias'}`;
    const bar = document.createElement('i');
    bar.style.height = `${Math.max(c.n ? 6 : 2, (c.n / max) * 100)}%`;
    const lab = document.createElement('small');
    lab.textContent = c.d.toLocaleDateString('es', { weekday: 'narrow' }).toUpperCase();
    col.append(Object.assign(document.createElement('em'), { textContent: c.n }), bar, lab);
    wrap.append(col);
  }
  return wrap;
}

function neighborsBlock(id, title) {
  const ids = neighbors.get(id) || [];
  const frag = document.createDocumentFragment();
  const feats = ids.map((n) => byId.get(n)?.f).filter(Boolean);
  if (!feats.length) return frag;
  frag.append(ranking(`${title} · ${periodTxt()}`, rankRows(feats, count), 'compact'));
  return frag;
}

function rankRows(feats, val) {
  return feats.map((f) => [f, val(f.id)])
    .sort((a, b) => b[1] - a[1] || count(b[0].id) - count(a[0].id) || a[0].properties.name.localeCompare(b[0].properties.name, 'es'));
}

function ranking(title, rows, variant) {
  const frag = document.createDocumentFragment();
  frag.append(sectionTitle(title));
  if (!rows.length) {
    frag.append(Object.assign(document.createElement('div'), { className: 'empty', textContent: 'Sin noticias con estos filtros.' }));
    return frag;
  }
  const max = d3.max(rows, (r) => r[1]) || 1;
  const ol = document.createElement('ol');
  ol.className = `ranking${variant ? ` ${variant}` : ''}`;
  for (const [f, c] of rows) {
    const li = document.createElement('li');
    const b = button('', '', () => select(f.id, { reveal: true }));
    b.append(txt(f.properties.name), Object.assign(document.createElement('div'), { className: 'bar', style: `width:${(c / max) * 100}%` }));
    b.setAttribute('aria-label', `${f.properties.name}: ${c} ${c === 1 ? 'noticia' : 'noticias'}`);
    li.append(b, Object.assign(document.createElement('span'), { className: 'n', textContent: c.toLocaleString('es'), ariaHidden: 'true' }));
    ol.append(li);
  }
  frag.append(ol);
  return frag;
}

/* ---------- Lista de noticias ---------- */
// Se memoriza por día (las listas largas piden la etiqueta de miles de noticias)
const dayMemo = new Map();
function dayLabel(t) {
  const d0 = new Date(t); d0.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const key = `${+today}|${+d0}`;
  if (dayMemo.has(key)) return dayMemo.get(key);
  const diff = Math.round((today - d0) / 864e5);
  let s;
  if (diff <= 0) s = 'Hoy';
  else if (diff === 1) s = 'Ayer';
  else {
    s = d0.toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'short' }).replace(',', '').replace(/\.$/, '');
    s = s[0].toUpperCase() + s.slice(1);
  }
  dayMemo.set(key, s);
  return s;
}
const relevance = (i) => (i.confidence === 'alta' ? 0 : 1);

function newsList(title, list, { withPlace = false, group = true, sortable = true, paginate = true } = {}) {
  const frag = document.createDocumentFragment();
  const head = document.createElement('div');
  head.className = 'list-head';
  head.append(sectionTitle(title));
  frag.append(head);
  if (!list.length) {
    const p = document.createElement('div');
    p.className = 'empty';
    p.textContent = state.q ? `No hay noticias sobre «${pretty(state.q)}» con estos filtros.`
      : state.cat === 'all' ? `No hay noticias aquí en ${periodTxt()}.` : `No hay noticias de ${CATS[state.cat].label.toLowerCase()} en ${periodTxt()}.`;
    frag.append(p);
    return frag;
  }
  const byRel = sortable && state.sort === 'relevant';
  const sorted = [...list].sort(byRel ? (a, b) => relevance(a) - relevance(b) || T(b) - T(a) : (a, b) => T(b) - T(a));
  if (sortable && list.length > 1) {
    const sel = document.createElement('select');
    sel.className = 'sort';
    sel.setAttribute('aria-label', 'Ordenar noticias');
    sel.innerHTML = '<option value="recent">Más recientes</option><option value="relevant">Más relevantes</option>';
    sel.value = state.sort;
    sel.onchange = () => { state.sort = sel.value; state.shown = PAGE; renderPanel(); document.querySelector('.panel select.sort')?.focus(); };
    head.append(sel);
  }
  const ul = document.createElement('ul');
  ul.className = 'news';
  const groupOf = (i) => (byRel ? (i.confidence === 'alta' ? 'Nombran el lugar en el titular' : 'Lo mencionan en el texto') : dayLabel(T(i)));
  let last = null;
  const groupN = group ? d3.rollup(sorted, (v) => v.length, groupOf) : null;
  const render = (from, to) => sorted.slice(from, to).forEach((i) => {
    if (group) {
      const k = groupOf(i);
      if (k !== last) {
        last = k;
        const n = groupN.get(k);
        const li = document.createElement('li');
        li.className = 'group';
        li.setAttribute('role', 'presentation');
        li.append(Object.assign(document.createElement('h4'), { textContent: k }), Object.assign(document.createElement('span'), { textContent: `${n} ${n === 1 ? 'noticia' : 'noticias'}` }));
        ul.append(li);
      }
    }
    ul.append(card(i, withPlace));
  });
  const limit = paginate ? state.shown : sorted.length;
  render(0, limit);
  frag.append(ul);
  if (paginate && sorted.length > state.shown) {
    const more = button('more', `Ver más (${sorted.length - state.shown} restantes)`, () => {
      render(state.shown, state.shown + PAGE);
      state.shown += PAGE;
      if (state.shown >= sorted.length) more.remove();
      else more.textContent = `Ver más (${sorted.length - state.shown} restantes)`;
    });
    frag.append(more);
  }
  return frag;
}

function card(i, withPlace) {
  const li = document.createElement('li');
  li.className = 'item';
  const a = document.createElement('a');
  a.href = i.link;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = displayTitle(i);
  const meta = document.createElement('div');
  meta.className = 'meta';
  const src = document.createElement('span');
  src.className = 'src';
  src.textContent = i.source || 'Fuente desconocida';
  const time = document.createElement('time');
  time.dateTime = i.date;
  time.title = new Date(i.date).toLocaleString('es', { dateStyle: 'full', timeStyle: 'short' });
  time.textContent = ago(i.date);
  meta.append(src, txt('·'), time);
  if (withPlace && i.place) meta.append(txt('·'), txt(i.place));
  for (const c of i.cats || []) {
    if (c === 'general') continue;
    const t = document.createElement('span');
    t.className = 'tag';
    t.textContent = CATS[c]?.label ?? c;
    t.style.setProperty('--c', catColor(c));
    meta.append(t);
  }
  if (i.confidence === 'media') {
    const m = document.createElement('span');
    m.className = 'mention';
    m.tabIndex = 0;
    m.dataset.tip = 'El lugar aparece en el texto de la noticia, no en el titular';
    m.setAttribute('aria-label', 'Mención en el texto: el lugar aparece en el texto de la noticia, no en el titular');
    m.textContent = 'mención en el texto';
    meta.append(m);
  }
  li.append(a, meta);
  return li;
}

const txt = (s) => Object.assign(document.createElement('span'), { textContent: s });
const sectionTitle = (s) => Object.assign(document.createElement('h3'), { className: 'section-title', textContent: s });
function button(cls, label, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  if (cls) b.className = cls;
  if (label) b.textContent = label;
  b.onclick = onclick;
  return b;
}
function debounce(fn, ms) { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; }
