/*
 * Frugal IoT client - graph.html: readings from the server's GET /api/data drawn as one chart.
 *
 * Everything is in the page's URL, so a link shows the same chart to anyone allowed to read it - which
 * is what the server's MCP tool graph_link hands out (frugal-iot-server issue #44), and what the address
 * bar gives anyone who wants to send one on:
 *
 *   graph.html?device=dev/lotus/+/sht/temperature&from=2026-11-01&to=2026-11-08&bucket=1h&tz=Asia/Kolkata
 *
 * device is repeated or comma-separated and may use "+", exactly as /api/data takes it. With a bucket,
 * each series is drawn as its mean with a band from min to max; without, every reading. One y axis per
 * unit, so temperature and humidity can share a chart.
 *
 * No MQTT: this is history only. The server sends the page itself only to a logged-in browser, and a
 * 401 from /api/data (a session that ended while the page was open) goes to the login page and back.
 */

import { Chart, addAlpha, axisToggle, gapSegment, pickColor, pinchZoom, timeAxis, withGaps } from './graph.js';
import { configSet, el, getString, redirectToLogin, unitSymbol } from './core.js';
import { dataUrl, fieldInfo, graphParams, nodeEntries, nodeLabel, seriesFromSenML } from './readings.js';

// Shared with map.html, and still exported from here for whoever imported them from here first
export { dataUrl, fieldInfo, graphParams, seriesFromSenML, withGaps };

// For a field the schema gives no colour, so lines are still told apart
const PALETTE = ['#1f77b4', '#d62728', '#2ca02c', '#9467bd', '#ff7f0e', '#17becf', '#8c564b', '#e377c2'];

// The Chart.js datasets and y scales for a set of series
export function chartData(series, { bucketMs }, entries = new Map()) {
  const nodes = new Set(series.map((s) => s.node));
  const scales = {};
  const datasets = [];
  const taken = []; // colours already drawn
  series.forEach((s, i) => {
    const info = fieldInfo(s.module, s.field);
    const unit = info.units || '';
    const axis = `y_${unit || 'none'}`;
    if (!scales[axis]) {
      const n = Object.keys(scales).length;
      scales[axis] = {
        type: 'linear', position: n % 2 ? 'right' : 'left',
        grid: { drawOnChartArea: n === 0 },
        title: { display: !!unit, text: unitSymbol(unit) },
        grace: '5%', // fitted; a tap on the axis switches to the schema's range (graph.js axisToggle)
        ...(info.min !== undefined || info.max !== undefined ? { fiFullRange: { min: info.min, max: info.max } } : {}),
      };
    }
    const { color } = pickColor(info.color || PALETTE[i % PALETTE.length], taken);
    taken.push(color);
    // The node only when there is more than one; the field always
    const label = `${nodes.size > 1 ? `${nodeLabel(s.node, entries.get(s.node))} ` : ''}${getString(info.name)}${unit ? ` (${unitSymbol(unit)})` : ''}`;
    if (s.mean) {
      const gap = bucketMs * 1.5;
      // The band first, so the line is drawn over it. "-1" fills to the dataset before.
      datasets.push({ label: `${label} min`, band: true, data: withGaps(s.min || [], gap), yAxisID: axis,
        borderWidth: 0, pointRadius: 0, fill: false });
      datasets.push({ label: `${label} max`, band: true, data: withGaps(s.max || [], gap), yAxisID: axis,
        borderWidth: 0, pointRadius: 0, fill: '-1', backgroundColor: addAlpha(color, 0.2) });
      const line = { label, data: s.mean.map((p) => ({ x: p.t, y: p.v })), gapMs: gap, yAxisID: axis,
        borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 0, fill: false };
      line.segment = gapSegment(line);
      datasets.push(line);
    } else {
      const line = { label, data: (s.points || []).map((p) => ({ x: p.t, y: p.v })), yAxisID: axis,
        borderColor: color, backgroundColor: color, borderWidth: 1, pointRadius: 1, fill: false };
      line.segment = gapSegment(line);
      datasets.push(line);
    }
  });
  return { datasets, scales };
}

class GraphPage extends HTMLElement {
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
    const params = graphParams(window.location.search);
    this.replaceChildren(
      el('div', { class: 'fi-graphpage' }, [
        // i8n: false - a title from the link is the asker's own words, not a key
        el('h1', { class: 'fi-graphpage__title', i8n: false, textContent: params.title || getString('Readings') }),
        this.subtitle = el('p', { class: 'fi-graphpage__subtitle' }),
        this.status = el('p', { class: 'fi-graphpage__status', textContent: getString('Loading...') }),
        el('div', { class: 'fi-graphpage__chart' }, [this.canvas = el('canvas')]),
      ]),
    );
    if (!params.devices.length) return this.message(getString('Nothing to graph - the link names no device'));
    this.subtitle.textContent = [params.devices.join(', '), params.bucket, params.tz].filter(Boolean).join(' · ');

    // The schema, for names, units and colours. A failure costs only those.
    const config = await fetch('/config.json');
    if (config.status === 401) return redirectToLogin();
    if (config.ok) configSet(await config.json());

    const response = await fetch(dataUrl(params));
    if (response.status === 401) return redirectToLogin();
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      return this.message(`${getString('Could not load the readings')}: ${(body && body.message) || response.status}`);
    }
    const series = seriesFromSenML(body);
    if (!series.length) return this.message(getString('No readings for that time'));
    const entries = await nodeEntries([...new Set(series.map((s) => s.node))], params);
    this.status.hidden = true;
    this.draw(series, params, entries);
  }

  draw(series, params, entries) {
    const { datasets, scales } = chartData(series, params, entries);
    this.chart = new Chart(this.canvas, {
      type: 'line',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        parsing: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        scales: this.scales = {
          x: timeAxis({ adapters: { date: { zone: params.tz } } }),
          ...scales,
        },
        plugins: {
          // The min and max bands explain themselves; listing them would double the legend
          legend: { labels: { filter: (item, data) => !data.datasets[item.datasetIndex].band } },
          tooltip: { filter: (item) => !item.dataset.band },
        },
      },
      plugins: [axisToggle(this.scales)],
    });
    pinchZoom(this.canvas, () => this.chart, this.scales, 'x');
  }
}
customElements.define('fi-graph-page', GraphPage);
