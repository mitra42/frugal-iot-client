/*
 * Frugal IoT client - time-series graphing, wrapping Chart.js with the Luxon date adapter inlined.
 *
 * Kept separate because Chart.js is the largest dependency here, and a page that never draws a
 * graph should not pay for it.
 */

import async from '/node_modules/async/dist/async.mjs'; // https://caolan.github.io/async/v3/docs.html
import { Chart, _adapters, registerables } from '/node_modules/chart.js/dist/chart.js'; // https://www.chartjs.org
import { parse } from "csv-parse"; // https://csv.js.org/parse/distributions/browser_esm/
import { DateTime } from 'luxon'; // for the chartjs-adapter-luxon copy below
import { CssUrl, el, getString, mqtt_client, nowMs, standaloneTopic } from './core.js';
import { dataUrl, seriesFromSenML } from './readings.js';
import { MqttElement, MqttReceiver } from './widgets.js';

Chart.register(...registerables); //TODO figure out how to only import that chart types needed

const FORMATS = {
  datetime: DateTime.DATETIME_MED_WITH_SECONDS,
  millisecond: 'h:mm:ss.SSS a',
  second: DateTime.TIME_WITH_SECONDS,
  minute: DateTime.TIME_SIMPLE,
  hour: DateTime.TIME_SIMPLE,
  day: {day: 'numeric', month: 'short'},
  week: 'DD',
  month: {month: 'short', year: 'numeric'},
  quarter: "'Q'q - yyyy",
  year: {year: 'numeric'}
};

// noinspection JSCheckFunctionSignatures
_adapters._date.override({
  _id: 'luxon', // DEBUG

  /**
   * @private
   */
  _create: function(time) {
    return DateTime.fromMillis(time, this.options);
  },

  init(chartOptions) {
    if (!this.options.locale) {
      this.options.locale = chartOptions.locale;
    }
  },

  formats: function() {
    return FORMATS;
  },

  parse: function(value, format) {
    const options = this.options;

    const type = typeof value;
    if (value === null || type === 'undefined') {
      return null;
    }

    if (type === 'number') {
      value = this._create(value);
    } else if (type === 'string') {
      if (typeof format === 'string') {
        value = DateTime.fromFormat(value, format, options);
      } else {
        value = DateTime.fromISO(value, options);
      }
    } else if (value instanceof Date) {
      value = DateTime.fromJSDate(value, options);
    } else if (type === 'object' && !(value instanceof DateTime)) {
      value = DateTime.fromObject(value, options);
    }

    return value.isValid ? value.valueOf() : null;
  },

  format: function(time, format) {
    const datetime = this._create(time);
    return typeof format === 'string'
      ? datetime.toFormat(format)
      : datetime.toLocaleString(format);
  },

  add: function(time, amount, unit) {
    const args = {};
    args[unit] = amount;
    return this._create(time).plus(args).valueOf();
  },

  diff: function(max, min, unit) {
    return this._create(max).diff(this._create(min)).as(unit).valueOf();
  },

  startOf: function(time, unit, weekday) {
    if (unit === 'isoWeek') {
      weekday = Math.trunc(Math.min(Math.max(0, weekday), 6));
      const dateTime = this._create(time);
      return dateTime.minus({days: (dateTime.weekday - weekday + 7) % 7}).startOf('day').valueOf();
    }
    return unit ? this._create(time).startOf(unit).valueOf() : time;
  },

  endOf: function(time, unit) {
    // noinspection JSCheckFunctionSignatures
    return this._create(time).endOf(unit).valueOf();
  }
});
/* =============== End of code copied from chartjs-adapter-luxon.esm.js ==================== */

// TODO mqtt_client should be inside the MqttClient class
// https://github.com/mitra42/frugal-iot-client/issues/41
let graph;  // Will hold a default MqttGraph once user chooses to graph anything

const DAY_MS = 86400000;
// A graph shows a count of one unit: 0 is live readings only, whatever the unit. Days are read a day
// file at a time; weeks and months are too many files and points for that, so /api/data buckets them.
const UNITS = {
  D: { title: 'Days' },
  W: { ms: 7 * DAY_MS, bucket: '1h', bucketMs: 3600000, title: 'Weeks' },
  M: { ms: 30 * DAY_MS, bucket: '6h', bucketMs: 6 * 3600000, title: 'Months' },
};

// ============= Topic manipulation - some of these may end up in a new MqttPacket class
class MqttGraph extends MqttElement {
  constructor() {
    super();
    this.datasets = []; // Child elements will add/remove chartjs datasets here
    this.state.dataFrom = null;
    this.state.yAxisCount = 0; // 0=left, 1=right
    this.state.leftInProgress = 0;
    this.state.unit = 'D';
    this.state.count = 0;
    this.state.scales = { // Start with an xAxis and add axis as needed
      xAxis: timeAxis({ axis: 'x' }),
    };
  }
  static get graph() { // TODO-46 probably belongs in MqttReceiver
    if (!graph) { // global
      // See if there is a graphContainer as a specific place to put this otherwise end of document
      const graphContainer = document.getElementById('graph-container') || document.body
      graph = el('mqtt-graph'); // graph is global
      graphContainer.append(graph);
    }
    return graph;
  }

  // Note - makeChart is really fussy, the canvas must be inside something with a size.
  // For some reason, this does not work by adding inside the render - i.e. to the virtual Dom.
  loadContent() {
    this.canvas = el('canvas');
    // Chart.js sizes a responsive chart from this div, so it holds only the canvas
    this.append(el('div', {slot: "chart", style: "position: relative; width: 100%; height: min(60vh, 75vw); min-height: 220px;"}, [this.canvas]));
    // On the canvas, not the chart, so it outlives makeChart's rebuilds
    pinchZoom(this.canvas, () => this.chart, this.state.scales, 'xAxis');
    this.makeChart();
  }
  shouldLoadWhenConnected() {return true;}
  addScale(id, o) {
    o.grid = { drawOnChartArea: !this.state.yAxisCount } // only want the grid lines for one axis to show u
    o.position = ((this.state.yAxisCount++) % 2) ? 'right' : 'left';
    this.state.scales[id] = o;
  }
  makeChart() {
    if (this.chart) {
      this.chart.destroy();
    }
    this.chart = new Chart(
      this.canvas,
      {
        type: 'line', // Really want it to be a line
        data: {
          datasets: this.datasets,
        },
        options: {
          responsive: true,
          maintainAspectRatio: false, // the height comes from the div around the canvas
          scales: this.state.scales,
          plugins: {
            // The min and max bands explain themselves; listing them would double the legend
            legend: { labels: { filter: (item, data) => !data.datasets[item.datasetIndex].band } },
            tooltip: { filter: (item) => !item.dataset.band },
          },
          elements: { // https://www.chartjs.org/docs/latest/configuration/elements.html
            point: {
              radius: 1,
            },
            line: {
              borderWidth: 1,
            }
          }
        },
        plugins: [axisToggle(this.state.scales)],
      }
    );
  }
  graphFileNameForDate(d) {
    return d.toISOString().substring(0,10) + ".csv";
  }
  // ⬅︎ one more of the unit, ↺ one less
  graphnavleft() {
    resetZoom(this.chart, this.state.scales, 'xAxis');
    this.state.count++;
    if (this.state.unit === 'D') this.dayBack(); else this.loadBuckets();
  }
  graphnavright() {
    resetZoom(this.chart, this.state.scales, 'xAxis');
    if (!this.state.count) return;
    // One week less is six days, one month less three weeks - never an empty "0 weeks"
    if (this.state.unit !== 'D' && this.state.count === 1) {
      return this.state.unit === 'W' ? this.setUnit('D', 6) : this.setUnit('W', 3);
    }
    this.state.count--;
    if (this.state.unit === 'D') this.dayForward();
    else if (this.state.count) this.loadBuckets();
    else this.leaveBuckets();
  }
  dayBack(cb) {
    let first = !this.state.dateFrom; // null or date
    if (first) {
      this.state.dateFrom = new Date();
    } else {
      this.state.dateFrom.setDate(this.state.dateFrom.getDate()-1); // Note this rolls over between months ok
    }
    let filename = this.graphFileNameForDate(this.state.dateFrom);
    this.addDataFrom(filename, first, cb);
  }
  // Return a list of filenames to allow a newly added GraphDataset to catch up on old data
  get graphNavleftFilenames() {
    let filenames = [];
    if (this.state.dateFrom) {
      let d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      filenames.push(this.graphFileNameForDate(d));
      while (d > this.state.dateFrom) {
        d.setDate(d.getDate() - 1);
        filenames.push(this.graphFileNameForDate(d));
      }
    }
    return filenames;
  }

  addDataFrom(filename, first, cb) {
    this.working(1);
    async.each(this.children, ((ds,cb) => {
      if (ds.addDataFrom) {
        ds.addDataFrom(filename, first, cb);
      } else {
        cb();
      }
    }),() => { // Note ds.addDataFrom does not return an error via cb, if cannot read file will just skip that line
      this.chart.update();
      this.working(-1);
      if (cb) cb();
    } );
  }
  // ⬅︎ shows an hourglass while anything is loading
  working(delta) {
    this.state.leftInProgress += delta;
    this.state.imageLeft.textContent = this.state.leftInProgress ? "⌛" : "⬅︎";
  }
  // What /api/data is asked for now; null for days, or for a count of 0
  get rangeParams() {
    const u = UNITS[this.state.unit];
    return (u.bucket && this.state.count) ? {
      from: String(nowMs() - this.state.count * u.ms), to: '', bucket: u.bucket, bucketMs: u.bucketMs,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    } : null;
  }
  // D, W or M, at a count of 1 unless stepping down from a larger unit
  setUnit(unit, count = 1) {
    resetZoom(this.chart, this.state.scales, 'xAxis');
    this.state.unit = unit;
    this.state.count = count;
    this.state.dateFrom = null;
    this.showUnit();
    if (unit === 'D') {
      this.leaveBuckets();
      // One day at a time, newest first: each day's merge assumes the days after it are already in
      async.timesSeries(count, (i, cb) => this.dayBack(cb));
    } else {
      this.loadBuckets();
    }
  }
  // Every line in one request: the server allows a user only two reads at once
  async loadBuckets() {
    const params = this.rangeParams;
    const lines = Array.from(this.children).filter(ds => ds.showBuckets && ds.mt);
    const asked = this.state.bucketAsked = (this.state.bucketAsked || 0) + 1;
    this.working(1);
    const found = await fetchBuckets(lines.map(ds => ds.mt.topicPath), params);
    this.working(-1);
    if (asked !== this.state.bucketAsked) return; // clicked again since; that answer wins
    if (found) lines.forEach(ds => ds.showBuckets(found.get(ds.mt.topicPath), params));
    this.chart.update();
  }
  // Back to raw readings, with none but what arrives live
  leaveBuckets() {
    Array.from(this.children).forEach(ds => ds.leaveBuckets && ds.leaveBuckets());
    if (this.chart) this.chart.update();
  }
  // graph.html showing the same lines over the same period - without the live readings, and to anyone
  // who may read them
  get shareUrl() {
    const mts = Array.from(this.children).filter(ds => ds.mt).map(ds => ds.mt);
    const title = graphTitle(mts.map(mt => ({
      project: (mt.projectMt && mt.projectMt.usableName) || mt.topicPath.split('/')[1],
      field: getString(mt.name || mt.leaf),
    })));
    return graphLink(mts.map(mt => mt.topicPath), this.state.unit, this.state.count, new URL('graph.html', import.meta.url).href, title);
  }
  async share() {
    const url = this.shareUrl;
    const btn = this.state.shareButton;
    try {
      if (navigator.share) {
        await navigator.share({ url });
        return;
      }
      await navigator.clipboard.writeText(url);
      btn.textContent = '✓';
      btn.title = getString('Link copied');
      setTimeout(() => { btn.textContent = '🔗'; btn.title = getString('Share'); }, 2000);
    } catch (err) {
      if (err && err.name === 'AbortError') return; // the share sheet was closed
      window.open(url, '_blank'); // no share or clipboard here: the page itself can be shared from its address bar
    }
  }
  showUnit() {
    Object.entries(this.state.unitButtons || {}).forEach(([u, b]) => b.setAttribute('aria-pressed', String(u === this.state.unit)));
  }
  dayForward() {
    if (this.state.dateFrom) {
      this.state.dateFrom.setDate(this.state.dateFrom.getDate() + 1); // Note this rolls over between months ok
      if (this.state.dateFrom > new Date()) {
        this.state.dateFrom = null; // Reset to "first"
      }
    }
    let d = this.state.dateFrom; // maybe null
    if (d) {
      d = new Date(this.state.dateFrom);
      d.setUTCHours(0,0,0,0);
    }
    Array.from(this.children).forEach(ds => {
      if (ds.removeDataBefore) {
        ds.removeDataBefore(d); // maybe null
      }
    });
    this.chart.update();
  }
  // Called when data on one of the datasets has changed, can do an update, (makeChart is for more complex changes)
  dataChanged() {
    this.chart.update();
  }
  // Each line comes with its min..max band, empty until it is bucketed. Chart.js finds a line's
  // points by its place in this array, so it changes only when a line is added or removed, and the
  // chart is rebuilt then.
  addDataset(chartdataset) {
    this.assignColor(chartdataset);
    const band = { band: true, owner: chartdataset, yAxisID: chartdataset.yAxisID, borderWidth: 0, pointRadius: 0 };
    // Before the line, so it is drawn over them; "-1" fills max down to the min just before it
    this.datasets.push(
      { ...band, label: `${chartdataset.label} min`, data: [], fill: false },
      { ...band, label: `${chartdataset.label} max`, data: [], fill: '-1', backgroundColor: addAlpha(chartdataset.borderColor, 0.2) },
      chartdataset);
    this.makeChart();
  }
  // Only the graph knows what is already drawn, so it is the graph that decides how far a line has
  // to move off its schema colour. Lowest variant clear of the others, so removing a line frees its colour.
  assignColor(chartdataset) {
    const taken = this.datasets.filter(d => !d.band).map(d => d.borderColor);
    const { color, n } = pickColor(chartdataset.baseColor, taken);
    chartdataset.colorVariant = n;
    chartdataset.borderColor = color; // also sets colour of point
    chartdataset.backgroundColor = addAlpha(chartdataset.borderColor, 0.3); // 30% opacity
  }
  // The points of a line's band; null empties it
  setBands(owner, min, max) {
    const [lo, hi] = this.datasets.filter(d => d.owner === owner);
    if (!lo) return;
    lo.data = min || [];
    hi.data = max || [];
  }
  removeDataset(chartdataset) {
    // Removes a single chartjs dataset object, and its band, from this graph and redraws.
    if (!this.datasets.includes(chartdataset)) return;
    for (let i = this.datasets.length - 1; i >= 0; i--) {
      const d = this.datasets[i];
      if (d === chartdataset || d.owner === chartdataset) this.datasets.splice(i, 1);
    }
    this.makeChart();
  }
  render() {
    return ( [
      el('link', {rel: 'stylesheet', href: CssUrl}),
      // TODO see https://www.chartjs.org/docs/latest/configuration/responsive.html#important-note div should ONLY contain canvas
      el("div", {class: 'outer mqtt-graph'}, [
        el('slot', {name: "chart"}), // This is <div><canvas></div>
        // Under the x axis, so the chart has the panel's whole width on a phone
        el('div', {class: 'mqtt-graph__controls'}, [
          this.state.imageLeft = el('button', {type: 'button', class: "graphnavleft", textContent: "⬅︎", title: 'Further back', onclick: this.graphnavleft.bind(this)}),
          ...Object.keys(UNITS).map(u => (this.state.unitButtons ||= {})[u] = el('button', {
            type: 'button', class: 'graphunit', textContent: u, i8n: false, title: UNITS[u].title,
            'aria-pressed': String(u === this.state.unit), onclick: () => this.setUnit(u),
          })),
          el('button', {type: 'button', class: "graphnavright", textContent: "↺", title: 'Less far back', onclick: this.graphnavright.bind(this)}),
          this.state.shareButton = el('button', {type: 'button', class: "graphshare", textContent: "🔗", title: 'Share', onclick: () => this.share()}),
        ]),
        el('slot', {}), // This is the slot where the GraphDatasets get stored
      ])
    ] );
  }
}
customElements.define('mqtt-graph', MqttGraph);

/* ===== Colour helpers ==========
   The schema gives one colour per kind of reading, so two humidities on the same graph arrive the
   same blue. pickColor keeps it when it stands apart, and otherwise picks a distinct one. */

// Only the names likely to appear in a schema; anything else falls through and is used unchanged.
const namedColors = {
  black: [0, 0, 0], gray: [128, 128, 128], grey: [128, 128, 128], white: [255, 255, 255],
  red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255], purple: [128, 0, 128],
  brown: [165, 42, 42], orange: [255, 165, 0], yellow: [255, 255, 0], pink: [255, 192, 203],
  cyan: [0, 255, 255], magenta: [255, 0, 255],
};

function colorToRgb(color) {
  if (!color) return null;
  const c = color.toLowerCase().trim();
  if (c.startsWith('#')) {
    const hex = c.length === 4 ? c[1] + c[1] + c[2] + c[2] + c[3] + c[3] : c.slice(1, 7);
    if (hex.length !== 6) return null;
    return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
  }
  if (c.startsWith('rgb')) {
    const parts = c.match(/[\d.]+/g);
    return parts && parts.length >= 3 ? parts.slice(0, 3).map(Number) : null;
  }
  return namedColors[c] || null;
}

function addAlpha(color, alpha) {
  if (!color) return color;
  if (color.startsWith('rgba')) return color.replace(/[\d.]+\)$/, alpha + ')');
  const rgb = colorToRgb(color);
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : color;
}

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  return [h, s, l];
}

function hslToRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r, g, b].map(v => Math.round((v + m) * 255));
}

// n is how many lines already share this base colour: 0 keeps it, later ones step alternately either
// side in hue and lightness, so neighbours differ but all stay within a recognisable band.
function variantColor(baseColor, n) {
  const rgb = n && colorToRgb(baseColor);
  if (!rgb) return baseColor;
  let [h, s, l] = rgbToHsl(rgb);
  const step = (n % 2 ? 1 : -1) * Math.ceil(n / 2); // 1, -1, 2, -2 ...
  if (s < 0.15) s = 0.45;       // black and grey have no hue to rotate, so give the variants one
  if (l < 0.2 || l > 0.8) l = 0.45; // and no room to move either, so start them mid-range
  h = (h + step * 28 + 360) % 360;
  l = Math.min(0.75, Math.max(0.25, l + step * 0.08));
  const [vr, vg, vb] = hslToRgb([h, s, l]);
  return `rgb(${vr}, ${vg}, ${vb})`;
}

// Distinct on white and at a line's width - no yellow, nothing pale
const DISTINCT = ['#1f77b4', '#ff7f0e', '#2ca02c', '#d62728', '#9467bd', '#8c564b', '#e377c2', '#17becf', '#7f7f7f'];

// How far apart two colours look: hue in degrees (0-180), plus lightness; a grey against a hue counts as 90
function colorDistance(a, b) {
  const ra = colorToRgb(a), rb = colorToRgb(b);
  if (!ra || !rb) return a === b ? 0 : 90;
  const [ha, sa, la] = rgbToHsl(ra), [hb, sb, lb] = rgbToHsl(rb);
  const greyA = sa < 0.15, greyB = sb < 0.15;
  const dh = Math.abs(ha - hb);
  const hue = greyA && greyB ? 0 : (greyA || greyB) ? 90 : Math.min(dh, 360 - dh);
  return hue + 200 * Math.abs(la - lb);
}

// The schema's colour if it stands apart from every line drawn, else whichever of DISTINCT stands
// furthest from all of them
function pickColor(base, taken) {
  const nearest = (c) => Math.min(...taken.map(t => colorDistance(t, c)));
  if (base && (!taken.length || nearest(base) >= 40)) return { color: base, n: 0 };
  let best = 0;
  DISTINCT.forEach((c, i) => { if (nearest(c) > nearest(DISTINCT[best])) best = i; });
  return { color: DISTINCT[best], n: best + 1 };
}

/* ===== Shared with graph.html (graphpage.js) ========== */

const GAP_COLOR = 'rgb(0,0,0,0.2)';
// A node with nothing new to say still reports about once a minute (MIN_REPORT_INTERVAL_MS in core.js)
const MIN_GAP_MS = 60000;

// Readings further apart than this are a gap: 3x the node's usual spacing between reports, as the 90th
// percentile - a node reporting on change sends bursts seconds apart between hourly heartbeats, so most
// spacings are short and the median would call every heartbeat a gap; outages are long but few
function gapThreshold(times) {
  const diffs = [];
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return Infinity;
  diffs.sort((a, b) => a - b);
  return Math.max(3 * diffs[Math.floor(0.9 * (diffs.length - 1))], MIN_GAP_MS);
}

// dataset.gapMs if set (a bucketed line), else gapThreshold of its points - recomputed only when the count changes
function gapMsOf(dataset) {
  if (dataset.gapMs) return dataset.gapMs;
  const data = dataset.data || [];
  if (!dataset.gapCache || dataset.gapCache.n !== data.length) {
    const x = (dataset.parsing && dataset.parsing.xAxisKey) || 'x';
    const y = (dataset.parsing && dataset.parsing.yAxisKey) || 'y';
    dataset.gapCache = { n: data.length, ms: gapThreshold(data.filter(d => d[y] !== null).map(d => d[x])) };
  }
  return dataset.gapCache.ms;
}

// A dataset's segment options: grey and dashed across a null point or a silence longer than its gap,
// so a gap is seen as one, not as a steady reading. Needs spanGaps: true for the null points.
function gapSegment(dataset) {
  const isGap = (ctx) => ctx.p0.skip || ctx.p1.skip || (ctx.p1.parsed.x - ctx.p0.parsed.x > gapMsOf(dataset));
  return {
    borderColor: ctx => (isGap(ctx) ? GAP_COLOR : undefined),
    borderDash: ctx => (isGap(ctx) ? [6, 6] : undefined),
  };
}

// Chart.js points, with a null wherever the readings stop for longer than gapMs - for a band, which
// cannot be dashed, so it breaks instead of filling across days nobody measured
function withGaps(points, gapMs) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (i && points[i].t - points[i - 1].t > gapMs) out.push({ x: points[i - 1].t + 1, y: null });
    out.push({ x: points[i].t, y: points[i].v });
  }
  return out;
}

// Midnight is a major tick, labelled with its date in bold, so the hours either side say which day they are
function timeAxis(extra = {}) {
  return {
    type: 'time',
    ticks: {
      major: { enabled: true },
      font: (ctx) => (ctx.tick && ctx.tick.major ? { weight: 'bold' } : {}),
    },
    ...extra,
  };
}

// Zoom and pan the x axis with two fingers, or a trackpad pinch; a double tap goes back to the whole period.
// One finger is left to scroll the page. getChart because the chart is rebuilt under the same canvas.
function pinchZoom(canvas, getChart, scales, xId) {
  canvas.style.touchAction = 'pan-y'; // the browser keeps one-finger scrolling, and gives us the pinch
  const pointers = new Map(); // pointerId -> clientX
  let start = null; // the times under the two fingers when they went down
  const scaleOf = () => { const chart = getChart(); return chart && chart.scales[xId]; };
  const valueAt = (scale, clientX) => scale.getValueForPixel(clientX - canvas.getBoundingClientRect().left);
  canvas.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, e.clientX);
    const scale = scaleOf();
    if (pointers.size === 2 && scale) {
      const [a, b] = [...pointers.values()].sort((p, q) => p - q);
      start = { a: valueAt(scale, a), b: valueAt(scale, b) };
      remember(getChart(), scales, xId);
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, e.clientX);
    const scale = scaleOf();
    if (pointers.size !== 2 || !start || !scale) return;
    const [a, b] = [...pointers.values()].sort((p, q) => p - q);
    const left = canvas.getBoundingClientRect().left;
    setZoom(getChart(), scales, xId, zoomFor(start.a, start.b, a - left, b - left, scale.left, scale.width));
  });
  const up = (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) start = null; };
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => canvas.addEventListener(t, up));
  // A trackpad pinch arrives as a wheel with ctrlKey; a plain wheel still scrolls the page
  canvas.addEventListener('wheel', (e) => {
    const scale = scaleOf();
    if (!e.ctrlKey || !scale) return;
    e.preventDefault();
    remember(getChart(), scales, xId);
    const at = valueAt(scale, e.clientX);
    const f = Math.exp(e.deltaY * 0.01);
    setZoom(getChart(), scales, xId, { min: at - (at - scale.min) * f, max: at + (scale.max - at) * f });
  }, { passive: false });
  canvas.addEventListener('dblclick', () => resetZoom(getChart(), scales, xId));
}

// The x range that keeps the times first under each finger (ta, tb) under them now, at pixels xa, xb
// on a scale starting at pixel left, width wide
function zoomFor(ta, tb, xa, xb, left, width) {
  if (xb - xa < 20) return null; // fingers too close together to say anything
  const span = (tb - ta) * width / (xb - xa);
  const min = ta - (xa - left) / width * span;
  return { min, max: min + span };
}

// The whole period, the first time a zoom starts, so a zoom never shows more than the graph has
function remember(chart, scales, xId) {
  const src = scales[xId];
  if (!chart || src.fiWhole) return;
  src.fiWhole = { min: chart.scales[xId].min, max: chart.scales[xId].max };
}

const MIN_ZOOM_MS = 60000;
function setZoom(chart, scales, xId, range) {
  const whole = scales[xId].fiWhole;
  if (!chart || !range || !whole) return;
  if (range.max - range.min >= whole.max - whole.min) return resetZoom(chart, scales, xId);
  if (range.max - range.min < MIN_ZOOM_MS) return;
  const shift = Math.max(0, whole.min - range.min) - Math.max(0, range.max - whole.max); // keep inside the whole
  for (const o of [scales[xId], chart.options.scales[xId]]) {
    o.min = range.min + shift;
    o.max = range.max + shift;
  }
  chart.update('none');
}

function resetZoom(chart, scales, xId) {
  const src = scales[xId];
  if (!src.fiWhole) return;
  delete src.fiWhole;
  for (const o of [src, chart && chart.options.scales[xId]].filter(Boolean)) {
    o.min = undefined;
    o.max = undefined;
  }
  if (chart) chart.update('none');
}

// A graph.html link for these topic paths over a count of a unit: rolling from now, so it stays current
function graphLink(paths, unit, count, base, title) {
  const n = Math.max(1, count); // 0 is live readings only, which graph.html does not have: a day is nearest
  const q = new URLSearchParams();
  paths.forEach(p => q.append('device', p));
  if (unit === 'D') {
    q.set('from', `-${n}d`);
  } else {
    q.set('from', `-${n * (unit === 'W' ? 7 : 30)}d`);
    q.set('bucket', UNITS[unit].bucket);
  }
  if (title) q.set('title', title);
  return `${base}?${q}`;
}

// "Lotus: Temperature, Humidity" - each project and each field once, the fields cut short after three
function graphTitle(lines) {
  const once = (key) => [...new Set(lines.map(l => l[key]).filter(Boolean))];
  const fields = once('field');
  const what = fields.length > 3 ? `${fields.slice(0, 3).join(', ')}…` : fields.join(', ');
  return [once('project').join(', '), what].filter(Boolean).join(': ');
}

// The y scale under a point of the canvas
function yScaleAt(chart, x, y) {
  return Object.values(chart.scales).find(s => s.axis === 'y' && x >= s.left && x <= s.right && y >= s.top && y <= s.bottom);
}

// A y axis fits its data; one with fiFullRange switches to that and back. scales is the options as
// built, set as well as the chart's own copy, so a chart rebuilt from them keeps the choice.
function toggleRange(chart, id, scales) {
  const src = scales[id];
  const full = src && src.fiFullRange;
  if (!full) return false;
  const next = (src.min === undefined && src.max === undefined) ? full : { min: undefined, max: undefined };
  for (const o of [src, chart.options.scales[id]]) {
    o.min = next.min;
    o.max = next.max;
  }
  chart.update();
  return true;
}

// A tap on a y axis toggles its range. A plugin, because onClick only hears the area inside the axes.
function axisToggle(scales) {
  return {
    id: 'fiAxisToggle',
    afterEvent(chart, { event }) {
      const s = yScaleAt(chart, event.x, event.y);
      const can = !!(s && scales[s.id] && scales[s.id].fiFullRange);
      if (event.type === 'mousemove') chart.canvas.style.cursor = can ? 'pointer' : '';
      if (event.type === 'click' && can) toggleRange(chart, s.id, scales);
    },
  };
}

class MqttGraphDataset extends MqttElement {
  /*
  chartdataset: { data[{value, time}], parsing: { xAixKey: 'time', yAxisKey: 'value' }
  graph: MqttGraph
  state: { data[{value, time}], name, color, min, max, yaxisid }
   */

  constructor() {
    super();
    // Do not make chartDataset here, as do not have attributes yet
  }
  get graph() {
    return this.parentElement;
  }
  // TODO clean up observedAttributes etc as this is not the superclass
  static get observedAttributes() {
      return MqttReceiver.observedAttributes.concat(['color', 'min', 'max', 'yaxisid', 'label','topic', 'type']); }
  static get integerAttributes() {
    return MqttReceiver.integerAttributes.concat(['min', 'max']) };

  // Called from MqttTopic to create a chartdataset
  makeChartDataset() {
    // Some other priorities that might be useful are at https://www.chartjs.org/docs/latest/samples/line/segments.html
    if (this.chartdataset) {
      console.error("Trying to create chartdataset twice");
    } else {
      // Fields only defined once - especially data
      // Unclear why reports unused for borderDash, which clear is used
      // noinspection JSUnusedGlobalSymbols,JSUnresolvedReference
      this.chartdataset = {
        data: this.mt.data, // Should be pointer to receiver's data set in MqttReceiver.valueSet
        stepped: this.mt.type === "bool" ? 'before' : false,
        fill: this.mt.type !== "bool" ? false : true, // Use true for fill, rely on backgroundColor
        spanGaps: true, // gapSegment draws across a null rather than leaving it blank
        parsing: {
          xAxisKey: 'time',
          yAxisKey: 'value'
        },
      };
      this.chartdataset.segment = gapSegment(this.chartdataset);
    }
    // Things that are changed by attributes
    this.chartdataset.label = this.state.label;
    // Only the schema colour is recorded here; MqttGraph.addDataset sets the line and fill colours,
    // varying this one against whatever is already on the graph.
    this.chartdataset.baseColor = this.state.color;
    this.chartdataset.yAxisID = this.state.yaxisid;
    // Should override display and position and grid of each axis used
  }

  // Normally the MqttTopic creates the MqttGraphDataset,
  // However, in an embedded case, just the GraphDataset is created and has to create the topic.
  makeTopic() {
    this.mt = standaloneTopic(this.state.topic, {
      type: this.state.type,
      min: this.state.min,
      max: this.state.max,
      color: this.state.color,
      graphdataset: this,
    });
    // noinspection JSUnresolvedReference
    if (!this.mt.name) {
      this.mt.name = this.mt.leaf;
    }
    this.mt.subscribe();
  }
  shouldLoadWhenConnected() {
    return this.state.type && (this.state.topic || this.mt);
  }

  // Note this gets called multiple times as the attributes are set
  loadContent() { // Happens when connected
    if (this.state.topic && !this.mt) { // When embedded
      this.makeTopic();
      this.state.yaxisid = this.mt.yaxisid; // topic will create an appropriate axis if reqd
      this.mt.createGraph();
    }
    // When creating embedded, this.chartdataset is created by MT.createGraph->MGD.makeChartDataset
    // but only once topic is defined
    if (this.chartdataset) {
      this.graph.addDataset(this.chartdataset);
    }
  }
  // noinspection JSUnusedGlobalSymbols
  dataChanged() { // Called when creating UX adds data.
    this.graph.dataChanged();
  }
  // Note this will not update the chart, but the caller will be fetching multiple data files and update all.
  addDataFrom(filename, first, cb) {
    //TODO this location may change
    this.mt.addDataFrom(filename, first, cb);
  }
  removeDataBefore(date) {
    this.mt.removeDataBefore(date);
  }
  // At a range beyond a day: the line becomes bucket means from /api/data, with a min..max band.
  // Readings after the last bucket stay, and live ones keep arriving after them.
  // One line joining a graph already at weeks or months
  async loadBuckets(params, cb) {
    const found = await fetchBuckets([this.mt.topicPath], params);
    if (found) this.showBuckets(found.get(this.mt.topicPath), params);
    cb();
  }
  showBuckets(found, params) {
    const s = found || { mean: [] }; // nothing in the period is shown as nothing, not as what was there before
    const mean = s.mean.map(p => ({ time: p.t, value: p.v }));
    const after = mean.length ? mean[mean.length - 1].time + params.bucketMs : Number(params.from);
    const live = this.mt.data.filter(d => d.time >= after && d.value !== null);
    // splice, not length = 0: Chart.js follows this array through its methods
    this.mt.data.splice(0, Infinity);
    for (const d of [...mean, ...live]) this.mt.data.push(d);
    const gap = params.bucketMs * 1.5;
    this.chartdataset.gapMs = gap;
    this.graph.setBands(this.chartdataset, withGaps(s.min || [], gap), withGaps(s.max || [], gap));
  }
  // Back to raw readings: empty until the caller loads a day, or live ones arrive
  leaveBuckets() {
    delete this.chartdataset.gapMs;
    this.graph.setBands(this.chartdataset, null);
    this.mt.data.splice(0, Infinity);
  }
  // Add any data left to get a new GraphDataSet up to speed with the chart
  addDataLeft() {
    const params = this.graph.rangeParams;
    if (params) {
      this.loadBuckets(params, () => this.dataChanged());
      return;
    }
    let filenames = this.graph.graphNavleftFilenames; // Note in reverse order, latest first.
    async.eachOfSeries(filenames, (filename, key, cb) => {
      this.addDataFrom(filename, !key, cb);
    }, () => {
      this.dataChanged();
    });
  }
  render() {
    return null; // Leave blank till can do something to control it
    /*
    return !this.isConnected ? null :
      el('span', { textContent: this.mt.name}); // TODO-46-line should be controls
     */
  }
}
customElements.define('mqtt-graphdataset', MqttGraphDataset);

// Fields' buckets from /api/data, as topic path -> series, or null for one with none in the period (a
// non-numeric field never has any); undefined when it could not be asked, which leaves the lines as they were
async function fetchBuckets(topicPaths, params) {
  if (!topicPaths.length) return new Map();
  const url = dataUrl({ ...params, devices: topicPaths });
  try {
    let response = await fetch(url);
    if (response.status === 503) { // busy with this user's other reads: it says when to come back
      await new Promise(resolve => setTimeout(resolve, 1000 * (Number(response.headers.get('Retry-After')) || 5)));
      response = await fetch(url);
    }
    if (!response.ok) {
      console.warn('Could not load buckets', url, response.status);
      return undefined;
    }
    const byPath = new Map(seriesFromSenML(await response.json()).filter(s => s.mean)
      .map(s => [`${s.node}/${s.module}/${s.field}`, s]));
    return new Map(topicPaths.map(p => [p, byPath.get(p) || null]));
  } catch (err) {
    console.warn('Could not load buckets', url, err.message);
    return undefined;
  }
}

// This event is used by custom dashboards to send
document.addEventListener('frugaliot:publish', ({detail}) => {
  if (mqtt_client && detail.topic && detail.value !== undefined)
    mqtt_client.publish(detail.topic, String(detail.value), detail.options || {retain: false, qos: 1}); // As for MqttTopic - see its constructor
});

// Public API for custom dashboards and pages that import this module.
// Add further exports here as dashboard needs grow (e.g. getString for i18n).

// Chart has the Luxon adapter above registered on it, so a page drawing its own chart (graph.html,
// graphpage.js) gets the same time axis as the dashboard's.
export { Chart, variantColor, addAlpha, pickColor, gapThreshold, gapSegment, withGaps, timeAxis, axisToggle, toggleRange, UNITS, pinchZoom, zoomFor, graphLink, graphTitle };
