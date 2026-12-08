# Pulso Local · prototipo

Mapa de España con noticias recientes (7 días) por provincia (52) y por municipio (8.131).

## Cómo usarlo
```
npm install          # solo la primera vez
npm run news         # recoge un turno de noticias reales (≈3-5 min, 0 €)
npm run serve        # abre http://localhost:5173
```
`npm run geo` regenera la geografía y `scripts/places.json` (solo si cambian los lugares).

## Cómo funciona la recogida (por turnos)
Buscar los 8.131 municipios en cada ejecución tardaría demasiado y Google News acabaría
respondiendo 429 (demasiadas peticiones). Por eso cada ejecución hace:

1. **Siempre:** las 52 provincias (dos búsquedas cada una: últimos 2 días y días 3-7),
   los 27 feeds RSS de medios de Madrid (`scripts/sources.json`) y los 179 municipios de Madrid.
2. **Un lote rotativo de `BATCH` municipios** (600 por defecto) del resto de España:
   primero los nunca recogidos (capitales de provincia, después los que aparecen en titulares
   de su provincia, después el resto alternando provincias) y luego los de `fetchedAt` más antiguo.
   Con 600 por turno y un turno cada 30 min, toda España se recorre en unas 7 horas.
3. Fusiona con el estado previo, quita duplicados y descarta noticias de más de 7 días.

Si se acerca el tope de tiempo (`MAX_SECONDS`, 320 s), los municipios que falten del lote
se dejan para el turno siguiente.

### Archivos de salida (`public/data/news/`)
- `index.json` → `{generatedAt, days, places:{PP:{name, level:'provincia', items}}, coverage:{PP:{total, fetched}}}`
- `PP.json` (uno por provincia) → `{generatedAt, places:{idINE:{name, level:'municipio', fetchedAt, items}}}`.
  Municipio ausente = aún no recogido; `items: []` con `fetchedAt` = recogido sin noticias.
- Cada noticia: `{title, link, source, date, cats[], confidence: 'alta'|'media', origin: 'google'|'rss'}`.

### Estado previo en GitHub Actions
Actions no guarda archivos entre ejecuciones. Al empezar, si los archivos no existen en local,
el script los descarga de la web ya publicada (`PREV_DATA_URL`). Si la descarga falla, empieza
de cero sin romperse. El workflow la construye como
`https://<propietario>.github.io/<repositorio>/data/news/` (si el repositorio se llama
`<usuario>.github.io`, hay que cambiarla a `https://<usuario>.github.io/data/news/`).

### Variables
| Variable | Por defecto | Para qué |
|---|---|---|
| `BATCH` | 600 | Municipios del lote rotativo (además de provincias y Madrid) |
| `PREV_DATA_URL` | (vacía) | URL de `data/news/` publicada, para recuperar el estado previo |
| `MAX_SECONDS` | 320 | Tope de tiempo: a partir de aquí no se empiezan más municipios del lote |
| `GAP_MS` | 150 | Separación mínima entre peticiones a Google (se alarga sola si llega un 429) |
| `CONCURRENCY` | 4 | Búsquedas simultáneas |

`node scripts/fetch-news.mjs --all` recoge todos los municipios de una vez (≈40 min; solo para
pruebas locales). Si aparecen muchos 429, sube `GAP_MS` (p. ej. 400) o baja `CONCURRENCY`.
Si falla más de la mitad de las búsquedas del turno, el script sale con error y no se publica
(la versión anterior sigue en línea).

## Precisión
- **Titular que nombra el lugar** → confianza `alta`; si solo aparece en el cuerpo → `media`
  (y solo se acepta si el titular tiene contexto local o el medio es local/regional).
- Se descartan titulares que nombran otro municipio de la misma provincia, u otra provincia/región.
- Nombres de una palabra: deben ir con mayúscula y no detrás de un nombre propio
  ("García Lorca", "Víctor Cáceres" no cuentan; "IBI" no es Ibi). Los muy ambiguos
  (≤ 4 letras, apellidos y palabras corrientes como Vera, Mora, Rota, Lucena…) exigen contexto: "en Vera", "de Lucena".
- "Castellar" no se confunde con "Castellar del Vallès" (se bloquean los nombres más largos de otros municipios).
- Algunas consultas de `places.json` se corrigen en el script (Vitoria-Gasteiz, València, Castelló de la Plana,
  Palma, Gernika-Lumo, Bizkaia, Gipuzkoa, Illes Balears; se quitan los paréntesis tipo "Noáin (Valle de Elorz)").

## Otras piezas
- **Geografía:** límites oficiales del IGN con códigos INE (paquete es-atlas).
- **Categorías:** palabras clave en el titular (sin IA todavía).

## Limitaciones conocidas
- Google News devuelve como máximo 100 resultados por búsqueda; los municipios fuera de Madrid
  se refrescan solo cuando les toca turno (cada ~7 h con la configuración actual).
- Los pueblos muy pequeños casi nunca tienen noticias en 7 días; muchos quedan con `items: []`.
- Nombres ambiguos: la regla de contexto elimina falsos positivos pero pierde algún titular real.
- Madrid capital se busca por "Ayuntamiento de Madrid" / "Madrid capital".
- Se muestran titular, medio, fecha y enlace al original; nunca el texto del artículo.
