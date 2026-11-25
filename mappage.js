/*
 * Frugal IoT client - map.html: readings from the server's GET /api/data drawn as pins on a map, each
 * at its node's location and coloured by its value. The map's counterpart to graph.html, reached the
 * same way - the server's MCP tool map_link hands these out (frugal-iot-server issue #44):
 *
 *   map.html?device=dev/lotus/+/sht/temperature&from=2026-11-01&to=2026-11-08&bucket=1h&tz=Asia/Kolkata
 *
 * The parameters are graph.html's, and a map always has a bucket (1h if the link gives none). Two more,
 * optional: field= (module/field) picks which field is shown first when the selection has several, and
 * agg= (mean, min or max) which value colours the pins.
 *
 * It opens on the whole period - each node's mean, min and max over all of it - and a slider steps
 * through the buckets to show the change. The colour scale is fixed over the whole period, so moving
 * the slider compares like with like.
 *
 * Where a node is comes from GET /api/locations (frugal-iot-server lib/locations.js): its location now,
 * and for a node with a GPS, its mean position and bounding box in each bucket. A box is drawn only
 * when the node moved further than a GPS wanders standing still. Only today's location set on the
 * dashboard is known, so a node moved and re-pinned has its old readings drawn at its new place.
 *
 * No MQTT: this is history only. Leaflet and the tile sources are the dashboard map's (map.js).
 */

import { BASE_NAME, fallbackTileLayer, leafletLoad, mapPrefsLoad, mapPrefsSave, mapSources } from './map.js';
import { configSet, el, getString, redirectToLogin, unitSymbol } from './core.js';
import { dataUrl, fieldInfo, graphParams, seriesFromSenML, UNIT_MS } from './readings.js';

const DEFAULT_BUCKET = '1h';
const AGGS = ['mean', 'min', 'max'];
// Further than this across, a box is movement rather than a GPS's wander while standing still
const MOVED_METRES = 25;
const METRES_PER_DEGREE = 111320;
// Cool to hot, so a temperature reads the way it should; and it reads for anything else as low to high
const RAMP = ['#2c7bb6', '#abd9e9', '#ffffbf', '#fdae61', '#d7191c'];
const NO_VALUE_COLOR = '#9e9e9e';

// ---- from the URL and the responses, with no Leaflet: what the tests cover --------------------

export function mapParams(search) {
  const p = graphParams(search);
  if (!p.bucket) {
    p.bucket = DEFAULT_BUCKET;
    p.bucketMs = UNIT_MS.h;
  }
  const q = new URLSearchParams(search);
  p.field = q.get('field') || '';
  p.agg = AGGS.includes(q.get('agg')) ? q.get('agg') : 'mean';
  return p;
}

// The /api/data request: count as well, so the whole period's mean can weigh each bucket by it
export function mapDataUrl(params) {
  return dataUrl(params, 'mean,min,max,count');
}

export function locationsUrl(nodes, { from, to, bucket, tz }) {
  const q = new URLSearchParams();
  q.set('node', nodes.join(','));
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (bucket) q.set('bucket', bucket);
  q.set('tz', tz);
  return `/api/locations?${q}`;
}

/*
 * The choices of what to map. A field on its own ("temperature") is every node's, from whichever
 * module measures it there - dev/lotus/+/+/temperature is sht on some nodes and aht20 on others, and
 * the point of the map is to compare them. Where more than one module measures a field, each is a
 * choice as well ("aht20/temperature"): ['humidity', 'temperature', 'aht20/temperature', ...]
 */
export function fieldsOf(series) {
  const modules = new Map();
  for (const s of series) {
    if (!modules.has(s.field)) modules.set(s.field, new Set());
    modules.get(s.field).add(s.module);
  }
  const out = [];
  for (const field of [...modules.keys()].sort()) {
    out.push(field);
    const ms = [...modules.get(field)].sort();
    if (ms.length > 1) out.push(...ms.map((m) => `${m}/${field}`));
  }
  return out;
}

// A choice from fieldsOf, or what a link asked for: field= may name a module the readings do not split by
export function chooseField(fields, asked) {
  if (fields.includes(asked)) return asked;
  const field = (asked || '').split('/').pop();
  return fields.includes(field) ? field : fields[0];
}

function matches(s, key) {
  return key.includes('/') ? `${s.module}/${s.field}` === key : s.field === key;
}

// The series a choice covers, for its name and units
export function seriesFor(series, key) {
  return series.find((s) => matches(s, key));
}

/*
 * For one choice: node -> Map(bucket start -> { mean, min, max, count }), the Map carrying .module -
 * which module it came from. A node with two modules measuring the field (aht20 and bmp280 on one
 * board) has one pin, so it shows the one with more readings in the period: the other is a choice.
 */
export function bucketsByNode(series, key) {
  const out = new Map();
  for (const s of series) {
    if (!matches(s, key)) continue;
    const buckets = new Map();
    let readings = 0;
    for (const agg of [...AGGS, 'count']) {
      for (const { t, v } of s[agg] || []) {
        if (!buckets.has(t)) buckets.set(t, {});
        buckets.get(t)[agg] = v;
        if (agg === 'count') readings += v;
      }
    }
    buckets.module = s.module;
    buckets.readings = readings;
    const had = out.get(s.node);
    if (!had || had.readings < readings) out.set(s.node, buckets);
  }
  return out;
}

// Every bucket start any node has, in order - the slider's stops
export function bucketTimes(byNode) {
  const times = new Set();
  for (const buckets of byNode.values()) for (const t of buckets.keys()) times.add(t);
  return [...times].sort((a, b) => a - b);
}

// A node's whole period: the mean weighed by each bucket's count, and the lowest min and highest max
export function wholePeriod(buckets) {
  let n = 0; let sum = 0; let min = Infinity; let max = -Infinity;
  for (const b of buckets.values()) {
    const c = b.count || 1;
    if (typeof b.mean === 'number') { n += c; sum += b.mean * c; }
    if (typeof b.min === 'number' && b.min < min) min = b.min;
    if (typeof b.max === 'number' && b.max > max) max = b.max;
  }
  if (!n) return null;
  return { mean: sum / n, min, max, count: n };
}

// What one node shows: at a bucket start, or the whole period when t is null
export function valueAt(buckets, t) {
  if (!buckets) return null;
  return t === null ? wholePeriod(buckets) : (buckets.get(t) || null);
}

// The colour scale: the lowest and highest of one aggregate across every node and bucket, so it does
// not change as the slider moves
export function scaleRange(byNode, agg) {
  let lo = Infinity; let hi = -Infinity;
  for (const buckets of byNode.values()) {
    for (const b of buckets.values()) {
      const v = b[agg];
      if (typeof v !== 'number') continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return Number.isFinite(lo) ? { lo, hi } : null;
}

const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgbHex = (rgb) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;

export function rampColor(v, range) {
  if (typeof v !== 'number' || !range) return NO_VALUE_COLOR;
  const f = range.hi > range.lo ? Math.min(1, Math.max(0, (v - range.lo) / (range.hi - range.lo))) : 0.5;
  const x = f * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(x));
  const a = hexRgb(RAMP[i]);
  const b = hexRgb(RAMP[i + 1]);
  return rgbHex(a.map((c, k) => c + (b[k] - c) * (x - i)));
}

// Black on the light middle of the ramp, white on its ends
export function textColorOn(hex) {
  const [r, g, b] = hexRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#000' : '#fff';
}

/*
 * Where to draw a node: { lat, lon, source, box? }, or null. entry is its /api/locations answer.
 * At a bucket, its GPS position in that bucket, or failing that where its GPS last put it before
 * then; for the whole period, the mean of its track with a box around all of it. A node with no
 * GPS readings is wherever it is now.
 */
export function positionAt(entry, t) {
  if (!entry) return null;
  const track = entry.track || [];
  const box = (bs) => ({
    south: Math.min(...bs.map((b) => b.south)), north: Math.max(...bs.map((b) => b.north)),
    west: Math.min(...bs.map((b) => b.west)), east: Math.max(...bs.map((b) => b.east)),
  });
  if (track.length && t === null) {
    const n = track.reduce((s, b) => s + b.count, 0);
    return {
      lat: track.reduce((s, b) => s + b.lat * b.count, 0) / n,
      lon: track.reduce((s, b) => s + b.lon * b.count, 0) / n,
      source: 'gps', box: box(track),
    };
  }
  if (track.length) {
    const here = track.find((b) => b.t === t);
    if (here) return { lat: here.lat, lon: here.lon, source: 'gps', box: box([here]) };
    const before = track.filter((b) => b.t < t).pop();
    if (before) return { lat: before.lat, lon: before.lon, source: 'gps' };
  }
  return entry.location ? { lat: entry.location.lat, lon: entry.location.lon, source: entry.location.source } : null;
}

/*
 * The time a bucket (or the whole period) covers, from start to end-exclusive. One bucket must read
 * as one: "17 Jun - 18 Jun" for a day's bucket looked like a period running up to the slider. So a
 * date-only label ends on its last day, not the midnight after it, and collapses to a single date;
 * formatRange drops what both ends share ("20 Apr 2026, 10:00 - 11:00").
 */
export function whenText(fmt, start, end, bucketMs) {
  const last = bucketMs >= UNIT_MS.d ? end - 1 : end;
  if (typeof fmt.formatRange === 'function') return fmt.formatRange(start, last);
  const a = fmt.format(start);
  const b = fmt.format(last);
  return a === b ? a : `${a} – ${b}`;
}

// Whether a box is movement worth drawing, rather than a GPS's wander
export function boxMoved(box) {
  if (!box) return false;
  const mid = ((box.south + box.north) / 2) * (Math.PI / 180);
  const dy = (box.north - box.south) * METRES_PER_DEGREE;
  const dx = (box.east - box.west) * METRES_PER_DEGREE * Math.cos(mid);
  return Math.hypot(dx, dy) > MOVED_METRES;
}

// A reading, to as many places as are worth reading on a pin
export function formatValue(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  return v.toFixed(a >= 100 ? 0 : (a >= 10 ? 1 : 2));
}

// graph.html for one node's field, over the same time
export function graphLinkFor(node, key, { from, to, bucket, tz }) {
  const q = new URLSearchParams();
  q.set('device', `${node}/${key}`);
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (bucket) q.set('bucket', bucket);
  q.set('tz', tz);
  return `graph.html?${q}`;
}

// ---- the page ----------------------------------------------------------------------------------

class MapPage extends HTMLElement {
  connectedCallback() {
    if (this.started) return;
    this.started = true;
    this.load().catch((err) => this.message(`${getString('Could not load the readings')}: ${err.message}`));
  }

  message(text) {
    this.status.textContent = text;
    this.status.hidden = false;
  }

  async load() {
    const params = this.params = mapParams(window.location.search);
    this.replaceChildren(
      el('div', { class: 'fi-mappage' }, [
        el('h1', { class: 'fi-graphpage__title', i8n: false, textContent: params.title || getString('Map') }),
        this.subtitle = el('p', { class: 'fi-graphpage__subtitle' }),
        this.status = el('p', { class: 'fi-graphpage__status', textContent: getString('Loading...') }),
        this.controls = el('div', { class: 'fi-mappage__controls', hidden: true }),
        this.canvas = el('div', { class: 'fi-mappage__map' }),
        this.timebar = el('div', { class: 'fi-mappage__time', hidden: true }),
        this.legend = el('div', { class: 'fi-mappage__legend', hidden: true }),
        this.unlocated = el('p', { class: 'fi-mappage__unlocated', hidden: true }),
      ]),
    );
    if (!params.devices.length) return this.message(getString('Nothing to map - the link names no device'));
    this.subtitle.textContent = [params.devices.join(', '), params.bucket, params.tz].filter(Boolean).join(' · ');

    // The schema, for names and units, and the tile sources. A failure costs only those.
    const config = await fetch('/config.json');
    if (config.status === 401) return redirectToLogin();
    if (config.ok) configSet(await config.json());

    const body = await this.fetchJson(mapDataUrl(params));
    if (!body) return undefined;
    this.series = seriesFromSenML(body).filter((s) => s.mean);
    if (!this.series.length) return this.message(getString('No readings for that time'));
    const nodes = [...new Set(this.series.map((s) => s.node))];
    const located = await this.fetchJson(locationsUrl(nodes, params));
    if (!located) return undefined;
    this.locations = new Map(located.nodes.map((n) => [n.node, n]));

    this.fields = fieldsOf(this.series);
    this.field = chooseField(this.fields, params.field);
    this.agg = params.agg;
    this.t = null;
    leafletLoad((err) => {
      if (err) return this.message(getString('Map unavailable'));
      this.status.hidden = true;
      this.makeMap();
      this.selectField(this.field);
    });
    return undefined;
  }

  // The body of a GET, or null having said why not
  async fetchJson(url) {
    const response = await fetch(url);
    if (response.status === 401) { redirectToLogin(); return null; }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      this.message(`${getString('Could not load the readings')}: ${(body && body.message) || response.status}`);
      return null;
    }
    return body;
  }

  makeMap() {
    const L = window.L;
    const map = this.map = L.map(this.canvas, { worldCopyJump: true });
    // The dashboard map's sources: its base map, and any others (imagery) as switches
    const sources = mapSources();
    const TileLayer = fallbackTileLayer(L);
    const deepest = Math.max(...sources.map((s) => s.maxzoom));
    const overlays = {};
    sources.forEach((s) => {
      const base = s.name === BASE_NAME;
      const layer = new TileLayer(s.url, {
        attribution: s.attribution,
        minZoom: s.minzoom,
        ...(base ? { maxNativeZoom: s.maxzoom, maxZoom: deepest } : { maxZoom: s.maxzoom }),
        ...(s.bounds ? { bounds: L.latLngBounds(s.bounds) } : {}),
      });
      if (base) layer.addTo(map);
      else (overlays[s.name] ||= L.layerGroup()).addLayer(layer);
    });
    this.rememberLayers(map, overlays);
    if (Object.keys(overlays).length) L.control.layers(null, overlays).addTo(map);
    this.boxes = L.layerGroup().addTo(map);
    this.pins = L.layerGroup().addTo(map);
    if (window.ResizeObserver) new ResizeObserver(() => map.invalidateSize()).observe(this.canvas);
  }

  /*
   * Imagery on or off as the dashboard's map has it for these nodes' project, and a switch here
   * changes it there too - so the two maps agree, and someone who turned imagery on once does not
   * find it missing here. Several projects: on if any has it, and a switch sets them all.
   */
  rememberLayers(map, overlays) {
    const projects = [...new Set(this.series.map((s) => s.node.split('/').slice(0, 2).join('/')))];
    const prefs = (twig) => mapPrefsLoad({ twig });
    Object.entries(overlays).forEach(([name, group]) => {
      if (projects.some((twig) => (prefs(twig).layers || {})[name])) group.addTo(map);
    });
    map.on('overlayadd overlayremove', (e) => {
      const name = Object.keys(overlays).find((n) => overlays[n] === e.layer);
      if (!name) return;
      projects.forEach((twig) => {
        const p = prefs(twig);
        p.layers = { ...(p.layers || {}), [name]: e.type === 'overlayadd' };
        mapPrefsSave({ twig }, p);
      });
    });
  }

  // A field chosen: its scale, its slider, and a map fitted to its nodes
  selectField(key) {
    this.field = key;
    this.byNode = bucketsByNode(this.series, key);
    this.times = bucketTimes(this.byNode);
    if (this.t !== null && !this.times.includes(this.t)) this.t = null;
    this.renderControls();
    this.renderTimebar();
    this.draw();
    this.fit();
  }

  renderControls() {
    const info = this.infoFor(this.field);
    const fieldChoice = this.fields.length > 1
      ? el('select', { class: 'fi-mappage__field', onchange: (e) => this.selectField(e.target.value) },
        this.fields.map((k) => {
          const o = el('option', { value: k, i8n: false, textContent: this.labelFor(k) });
          o.selected = k === this.field;
          return o;
        }))
      : el('span', { class: 'fi-mappage__fieldname', i8n: false, textContent: this.labelFor(this.field) });
    this.controls.replaceChildren(fieldChoice, el('span', { class: 'fi-mappage__aggs' }, AGGS.map((agg) => {
      const b = el('button', { class: 'fi-btn', type: 'button', textContent: agg[0].toUpperCase() + agg.slice(1),
        onclick: () => { this.agg = agg; this.renderControls(); this.draw(); } });
      b.setAttribute('aria-pressed', String(agg === this.agg));
      return b;
    })));
    this.controls.hidden = false;
  }

  renderTimebar() {
    const slider = this.slider = el('input', { class: 'fi-mappage__slider', type: 'range' });
    slider.min = '0';
    slider.max = String(Math.max(0, this.times.length - 1));
    slider.value = String(this.t === null ? this.times.length - 1 : this.times.indexOf(this.t));
    slider.disabled = this.times.length < 2;
    slider.setAttribute('aria-label', getString('Time'));
    // input, not change: it should follow the thumb as it is dragged
    slider.addEventListener('input', () => this.showTime(this.times[Number(slider.value)]));
    this.whole = el('button', { class: 'fi-btn', type: 'button', textContent: 'Whole period',
      onclick: () => this.showTime(null) });
    this.when = el('span', { class: 'fi-mappage__when', i8n: false });
    this.timebar.replaceChildren(this.whole, slider, this.when);
    this.timebar.hidden = false;
    this.renderWhen();
  }

  showTime(t) {
    this.t = t;
    this.renderWhen();
    this.draw();
  }

  renderWhen() {
    const { tz, bucketMs } = this.params;
    const opts = bucketMs >= UNIT_MS.d ? { dateStyle: 'medium' } : { dateStyle: 'medium', timeStyle: 'short' };
    let fmt;
    try { fmt = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { ...opts, timeZone: tz }); }
    catch { fmt = new Intl.DateTimeFormat(undefined, opts); }
    this.whole.setAttribute('aria-pressed', String(this.t === null));
    this.when.textContent = (this.t === null)
      ? (this.times.length ? whenText(fmt, this.times[0], this.times[this.times.length - 1] + bucketMs, bucketMs) : '')
      : whenText(fmt, this.t, this.t + bucketMs, bucketMs);
  }

  // Name and units of a choice: a field alone is named as the field, from the first module measuring it
  infoFor(key) {
    const s = seriesFor(this.series, key);
    return s ? fieldInfo(s.module, s.field) : { name: key };
  }

  // "Temperature", or "Temperature (aht20)" for one module's
  labelFor(key) {
    const name = getString(this.infoFor(key).name);
    return key.includes('/') ? `${name} (${key.split('/')[0]})` : name;
  }

  // Pins (and boxes) for the field, aggregate and time chosen
  draw() {
    const L = window.L;
    const info = this.infoFor(this.field);
    const unit = unitSymbol(info.units);
    const range = scaleRange(this.byNode, this.agg);
    this.pins.clearLayers();
    this.boxes.clearLayers();
    const unlocated = [];
    for (const [node, buckets] of this.byNode) {
      const where = positionAt(this.locations.get(node), this.t);
      if (!where) { unlocated.push(node); continue; }
      const value = valueAt(buckets, this.t);
      const color = rampColor(value && value[this.agg], range);
      if (boxMoved(where.box)) {
        L.rectangle([[where.box.south, where.box.west], [where.box.north, where.box.east]],
          { color, weight: 1, fillOpacity: 0.15, interactive: false }).addTo(this.boxes);
      }
      const pin = el('span', { class: 'fi-mappage__pin', i8n: false, textContent: formatValue(value && value[this.agg]) });
      pin.style.background = color;
      pin.style.color = textColorOn(color);
      L.marker([where.lat, where.lon], {
        icon: L.divIcon({ className: 'fi-mappage__pinicon', html: pin, iconSize: null }),
        title: node.split('/').pop(),
      }).bindPopup(() => this.popup(node, buckets.module, value, where, info, unit)).addTo(this.pins);
    }
    this.renderLegend(range, unit);
    this.unlocated.hidden = !unlocated.length;
    this.unlocated.replaceChildren(
      el('span', { textContent: 'No location' }),
      el('span', { i8n: false, textContent: `: ${unlocated.map((n) => n.split('/').pop()).join(', ')}` }),
    );
  }

  popup(node, module, value, where, info, unit) {
    const field = this.field.split('/').pop();
    const u = unit ? ` ${unit}` : '';
    const row = (label, v) => el('div', {}, [el('span', { textContent: label }), el('span', { i8n: false, textContent: `: ${v}` })]);
    return el('div', { class: 'fi-mappage__popup' }, [
      el('strong', { i8n: false, textContent: node.split('/').pop() }),
      el('div', { i8n: false, textContent: `${getString(info.name)} (${module})` }),
      ...(value ? [
        row('Mean', `${formatValue(value.mean)}${u}`),
        row('Min', `${formatValue(value.min)}${u}`),
        row('Max', `${formatValue(value.max)}${u}`),
        ...(value.count ? [row('Readings', String(value.count))] : []),
      ] : [el('div', { textContent: 'No readings for that time' })]),
      ...(where.source === 'gps' ? [el('div', { class: 'fi-mappage__note', textContent: 'From GPS' })] : []),
      el('a', { href: graphLinkFor(node, `${module}/${field}`, this.params), textContent: 'Graph' }),
    ]);
  }

  renderLegend(range, unit) {
    this.legend.hidden = !range;
    if (!range) return;
    const bar = el('span', { class: 'fi-mappage__ramp' });
    bar.style.background = `linear-gradient(to right, ${RAMP.join(', ')})`;
    const u = unit ? ` ${unit}` : '';
    this.legend.replaceChildren(
      el('span', { i8n: false, textContent: `${formatValue(range.lo)}${u}` }),
      bar,
      el('span', { i8n: false, textContent: `${formatValue(range.hi)}${u}` }),
    );
  }

  // Every node's whole-period position and any box, in view
  fit() {
    const L = window.L;
    const points = [];
    for (const node of this.byNode.keys()) {
      const where = positionAt(this.locations.get(node), null);
      if (!where) continue;
      points.push([where.lat, where.lon]);
      if (boxMoved(where.box)) points.push([where.box.south, where.box.west], [where.box.north, where.box.east]);
    }
    if (!points.length) {
      this.map.setView([0, 0], 2);
      return;
    }
    this.map.fitBounds(L.latLngBounds(points), { padding: [30, 30], maxZoom: 18 });
  }
}
customElements.define('fi-map-page', MapPage);
