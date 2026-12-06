// What a graph line is called and what colour it is drawn in. Chart.js cannot draw in jsdom (no
// canvas), so these test the two decisions made before the chart is built.
import '../test/setup.js';
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
let mock;

before(async () => {
  mock = await import('./mock.js');
  await import('../core.js');
  await import('../graph.js');
  mock.loadConfig(config);
});

describe('a legend entry names the device', () => {
  test('the label a graphdataset is given says which node the reading came from', () => {
    const { projectMt } = mock.runScenario('one-device');
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    // The label createGraph passes; it went through node (the element), absent on the card UI
    assert.equal(mt.fullName, 'Greenhouse North:SHT:Temperature');
  });
});

describe('lines sharing a schema colour are told apart', () => {
  const graph = () => new (customElements.get('mqtt-graph'))();
  const added = (g, baseColor) => {
    const ds = { baseColor };
    g.assignColor(ds);
    g.datasets.push(ds);
    return ds;
  };

  test('the first line keeps its colour, later ones differ from it and each other', () => {
    const g = graph();
    const colors = [0, 1, 2].map(() => added(g, '#008000').borderColor);
    assert.equal(colors[0], '#008000');
    assert.equal(new Set(colors).size, 3);
  });

  test('a different base colour is unaffected by how many share the first', () => {
    const g = graph();
    added(g, '#008000');
    added(g, '#008000');
    assert.equal(added(g, '#0000ff').borderColor, '#0000ff');
  });

  test('removing a line frees its colour for the next one', () => {
    const g = graph();
    added(g, 'brown');
    const second = added(g, 'brown');
    g.datasets.splice(g.datasets.indexOf(second), 1);
    assert.equal(added(g, 'brown').borderColor, second.borderColor);
  });

  test('a fill is the line colour at 30%', () => {
    const g = graph();
    assert.equal(added(g, '#008000').backgroundColor, 'rgba(0, 128, 0, 0.3)');
    assert.match(added(g, '#008000').backgroundColor, /^rgba\(\d+, \d+, \d+, 0\.3\)$/);
  });

  test('black has no hue to rotate, so its variants still differ', () => {
    const g = graph();
    const colors = [0, 1, 2].map(() => added(g, '#000000').borderColor);
    assert.equal(new Set(colors).size, 3);
  });
});

describe('an axis says what it measures', () => {
  // graphdataset.graph is the route to a graph that does not need a connected element or a canvas
  const axisOf = (mt, g) => { mt.graphdataset = { graph: g }; const id = mt.yaxisid; return g.state.scales[id]; };

  test('the title is drawn, and carries the unit symbol', () => {
    const { projectMt } = mock.runScenario('one-device');
    const g = new (customElements.get('mqtt-graph'))();
    const axis = axisOf(projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature, g);
    assert.equal(axis.title.display, true);
    assert.equal(axis.title.text, 'Temperature (°C)');
  });

  test('a reading with no unit in the schema gets a bare name', () => {
    const { projectMt } = mock.runScenario('one-device');
    const g = new (customElements.get('mqtt-graph'))();
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    mt.units = undefined;
    assert.equal(axisOf(mt, g).title.text, 'Temperature');
  });
});

describe('the y axis fits its data, and a tap switches to the full range', () => {
  const axisOf = (mt, g) => { mt.graphdataset = { graph: g }; const id = mt.yaxisid; return g.state.scales[id]; };

  test('a linear axis sets no min, and keeps the schema range to switch to', () => {
    const { projectMt } = mock.runScenario('one-device');
    const g = new (customElements.get('mqtt-graph'))();
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    const axis = axisOf(mt, g);
    assert.equal(axis.min, undefined);
    assert.equal(axis.grace, '5%');
    assert.deepEqual(axis.fiFullRange, { min: mt.min ?? 0, max: mt.max });
  });

  test('toggling sets the range on the options as built and on the chart, then clears both', async () => {
    const { toggleRange } = await import('../graph.js');
    const scales = { y: { fiFullRange: { min: 0, max: 5 } } };
    let updates = 0;
    const chart = { options: { scales: { y: {} } }, update: () => updates++ };
    assert.equal(toggleRange(chart, 'y', scales), true);
    assert.deepEqual([scales.y.min, scales.y.max, chart.options.scales.y.max], [0, 5, 5]);
    toggleRange(chart, 'y', scales);
    assert.deepEqual([scales.y.min, scales.y.max, chart.options.scales.y.min], [undefined, undefined, undefined]);
    assert.equal(updates, 2);
  });

  test('an axis with no full range does not toggle', async () => {
    const { toggleRange } = await import('../graph.js');
    assert.equal(toggleRange({ options: { scales: { y: {} } }, update() {} }, 'y', { y: {} }), false);
  });
});

describe('a gap is a silence longer than the series usually leaves', () => {
  test('a node reporting every 5 minutes: 15 minutes, so an outage still shows', async () => {
    const { gapThreshold } = await import('../graph.js');
    const minute = 60000;
    const times = [...Array.from({ length: 20 }, (_, i) => i * 5), 95 + 360].map((m) => m * minute);
    assert.equal(gapThreshold(times), 15 * minute);
  });
  test('hourly heartbeats with bursts between: the heartbeat is not a gap', async () => {
    const { gapThreshold } = await import('../graph.js');
    // dev/lotus/esp32-944104 aht20/temperature, 2026-12-03 12:00-18:00 UTC
    const times = ['12:31:11', '12:32:28', '12:33:28', '13:32:12', '14:32:21', '14:33:08', '14:34:38', '14:35:08',
      '14:35:38', '14:37:08', '14:38:38', '15:39:41', '16:39:49', '17:39:58', '17:40:46']
      .map((t) => Date.parse(`2026-12-03T${t}Z`));
    const gap = gapThreshold(times);
    assert.ok(gap > 61.5 * 60000, `${gap / 60000} minutes would dash the hourly reports`);
  });
  test('never under a minute, and no gaps at all with fewer than two readings', async () => {
    const { gapThreshold } = await import('../graph.js');
    assert.equal(gapThreshold([0, 1000, 2000, 3000]), 60000);
    assert.equal(gapThreshold([5]), Infinity);
  });
  test('a segment across a long silence, or a null, is dashed', async () => {
    const { gapSegment } = await import('../graph.js');
    const ds = { data: [0, 1, 2, 3, 10].map((m) => ({ time: m * 60000, value: 1 })), parsing: { xAxisKey: 'time', yAxisKey: 'value' } };
    const seg = gapSegment(ds);
    const ctx = (a, b, skip = false) => ({ p0: { parsed: { x: a * 60000 }, skip }, p1: { parsed: { x: b * 60000 } } });
    assert.equal(seg.borderDash(ctx(0, 1)), undefined);
    assert.deepEqual(seg.borderDash(ctx(3, 10)), [6, 6]);
    assert.deepEqual(seg.borderDash(ctx(0, 1, true)), [6, 6]);
  });
  test('a bucketed line uses its own gap', async () => {
    const { gapSegment } = await import('../graph.js');
    const seg = gapSegment({ data: [], gapMs: 90 * 60000 });
    assert.equal(seg.borderDash({ p0: { parsed: { x: 0 } }, p1: { parsed: { x: 3600000 } } }), undefined);
    assert.deepEqual(seg.borderDash({ p0: { parsed: { x: 0 } }, p1: { parsed: { x: 7200000 } } }), [6, 6]);
  });
});

describe('colours stand apart', () => {
  test('a second blue is not another blue', async () => {
    const { pickColor } = await import('../graph.js');
    const { color } = pickColor('#0000ff', ['#0000ff']);
    assert.equal(color, '#ff7f0e'); // the distinct colour furthest from blue
  });
  test('a different base already far enough away keeps its colour', async () => {
    const { pickColor } = await import('../graph.js');
    assert.equal(pickColor('#008000', ['#0000ff']).color, '#008000');
  });
  test('six lines of the same schema colour are six different, none of them pale', async () => {
    const { pickColor } = await import('../graph.js');
    const taken = [];
    for (let i = 0; i < 6; i++) taken.push(pickColor('#0000ff', taken).color);
    assert.equal(new Set(taken).size, 6);
    for (const c of taken.slice(1)) {
      const [r, g, b] = c.match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16));
      assert.ok(Math.max(r, g, b) + Math.min(r, g, b) < 2 * 0.75 * 255, `${c} is too pale`);
    }
  });
});

describe('a graph shows a count of one unit', () => {
  test('days read day files; weeks are hourly and months six-hourly from /api/data; 0 is live only', async () => {
    const { UNITS } = await import('../graph.js');
    assert.equal(UNITS.D.bucket, undefined);
    assert.equal(UNITS.W.bucket, '1h');
    assert.equal(UNITS.M.bucket, '6h');
    const g = new (customElements.get('mqtt-graph'))();
    assert.equal(g.state.unit, 'D');
    assert.equal(g.state.count, 0);
    assert.equal(g.rangeParams, null);
    g.state.unit = 'W';
    assert.equal(g.rangeParams, null);
    g.state.count = 2;
    const now = Date.now();
    assert.ok(Math.abs(Number(g.rangeParams.from) - (now - 14 * 86400000)) < 5000);
  });
});

describe('a line at a week or a month', () => {
  test('becomes bucket means with a min..max band, keeping live readings after the last bucket', async () => {
    const H = 3600000;
    const g = new (customElements.get('mqtt-graph'))();
    const ds = new (customElements.get('mqtt-graphdataset'))();
    g.appendChild(ds); // not connected, so no canvas or chart is made
    ds.mt = { topicPath: 'dev/lotus/a/sht/temperature', data: [{ time: 10, value: 1 }, { time: 3 * H, value: 22 }] };
    ds.chartdataset = { label: 'T', yAxisID: 'y', baseColor: '#ff0000', data: ds.mt.data };
    g.makeChart = () => {}; // no canvas in jsdom
    g.addDataset(ds.chartdataset);
    const saved = globalThis.fetch;
    let asked;
    globalThis.fetch = async (url) => {
      asked = url;
      return { ok: true, json: async () => [
        { bn: 'dev/lotus/a/', bt: 0 },
        { n: 'sht/temperature/mean', v: 20 }, { n: 'sht/temperature/min', v: 19 }, { n: 'sht/temperature/max', v: 21 },
        { n: 'sht/temperature/mean', v: 21, t: 3600 }, { n: 'sht/temperature/min', v: 20, t: 3600 }, { n: 'sht/temperature/max', v: 22, t: 3600 },
      ] };
    };
    try {
      await new Promise((done) => ds.loadBuckets({ from: '0', to: '', bucket: '1h', bucketMs: H, tz: 'UTC' }, done));
    } finally {
      globalThis.fetch = saved;
    }
    assert.match(asked, /bucket=1h/);
    assert.deepEqual(ds.mt.data, [{ time: 0, value: 20 }, { time: H, value: 21 }, { time: 3 * H, value: 22 }]);
    assert.equal(ds.chartdataset.gapMs, 1.5 * H);
    const bands = g.datasets.filter((d) => d.band);
    assert.equal(bands.length, 2);
    assert.equal(g.datasets.indexOf(ds.chartdataset), 2); // drawn over its band
    assert.equal(bands[0].data.length, 2);
    ds.leaveBuckets();
    // Nothing moves in the array: Chart.js finds each line's points by its place there
    assert.equal(g.datasets.length, 3);
    assert.equal(g.datasets.indexOf(ds.chartdataset), 2);
    assert.deepEqual(bands.map((b) => b.data.length), [0, 0]);
    assert.equal(ds.chartdataset.gapMs, undefined);
  });
});

describe('weeks and months ask for every line at once', () => {
  test('one /api/data request for all the lines, each given its own series, and none for a field with no readings', async () => {
    const g = new (customElements.get('mqtt-graph'))();
    g.makeChart = () => {};
    g.chart = { update() {} };
    g.state.imageLeft = { textContent: '' };
    const line = (path) => {
      const ds = new (customElements.get('mqtt-graphdataset'))();
      g.appendChild(ds);
      ds.mt = { topicPath: path, data: [{ time: 5, value: 1 }] };
      ds.chartdataset = { label: path, yAxisID: 'y', baseColor: '#ff0000', data: ds.mt.data };
      g.addDataset(ds.chartdataset);
      return ds;
    };
    const a = line('dev/lotus/a/sht/temperature');
    const b = line('dev/lotus/b/sht/temperature');
    const saved = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url) => {
      asked.push(url);
      return { ok: true, status: 200, json: async () => [
        { bn: 'dev/lotus/a/', bt: 0 }, { n: 'sht/temperature/mean', v: 20 }, { n: 'sht/temperature/min', v: 19 }, { n: 'sht/temperature/max', v: 21 },
      ] };
    };
    g.state.unit = 'W';
    g.state.count = 1;
    try {
      await g.loadBuckets();
    } finally {
      globalThis.fetch = saved;
    }
    assert.equal(asked.length, 1);
    assert.deepEqual(new URL(asked[0], 'https://x').searchParams.getAll('device'), ['dev/lotus/a/sht/temperature', 'dev/lotus/b/sht/temperature']);
    assert.deepEqual(a.mt.data, [{ time: 0, value: 20 }]);
    assert.deepEqual(b.mt.data, []); // nothing that week is shown as nothing
  });
});

describe('pinch zoom', () => {
  test('the times under the fingers stay under them', async () => {
    const { zoomFor } = await import('../graph.js');
    // a scale from pixel 0, 100 wide; fingers went down on t=20 and t=40, now spread to pixels 10 and 90
    const r = zoomFor(20, 40, 10, 90, 0, 100);
    assert.ok(Math.abs(r.min - 17.5) < 1e-9 && Math.abs(r.max - 42.5) < 1e-9);
    // moved together without spreading: a pan
    const p = zoomFor(20, 40, 30, 50, 0, 100);
    assert.deepEqual([p.min, p.max], [-10, 90]);
  });
  test('fingers almost together say nothing', async () => {
    const { zoomFor } = await import('../graph.js');
    assert.equal(zoomFor(20, 40, 50, 55, 0, 100), null);
  });
});

describe('sharing a graph', () => {
  const base = 'https://x/dashboard/graph.html';
  const devices = (url) => new URL(url).searchParams.getAll('device');
  test('the lines become device=, weeks and months keep their buckets', async () => {
    const { graphLink } = await import('../graph.js');
    const url = graphLink(['dev/lotus/a/sht/temperature', 'dev/lotus/b/sht/humidity'], 'W', 2, base);
    assert.deepEqual(devices(url), ['dev/lotus/a/sht/temperature', 'dev/lotus/b/sht/humidity']);
    assert.equal(new URL(url).searchParams.get('from'), '-14d');
    assert.equal(new URL(url).searchParams.get('bucket'), '1h');
    assert.equal(new URL(graphLink(['a/b/c/d/e'], 'M', 3, base)).searchParams.get('from'), '-90d');
  });
  test('days are every reading; 0, live only, is shared as a day', async () => {
    const { graphLink } = await import('../graph.js');
    const p = new URL(graphLink(['a/b/c/d/e'], 'D', 0, base)).searchParams;
    assert.equal(p.get('from'), '-1d');
    assert.equal(p.get('bucket'), null);
  });
});

describe('a shared graph is titled', () => {
  test('by its projects and fields, each once, cut short after three fields', async () => {
    const { graphTitle, graphLink } = await import('../graph.js');
    assert.equal(graphTitle([{ project: 'Lotus', field: 'Temperature' }, { project: 'Lotus', field: 'Temperature' }, { project: 'Lotus', field: 'Humidity' }]),
      'Lotus: Temperature, Humidity');
    assert.equal(graphTitle(['A', 'B', 'C', 'D'].map((field) => ({ project: 'Lotus', field }))), 'Lotus: A, B, C…');
    const url = graphLink(['a/b/c/d/e'], 'W', 1, 'https://x/graph.html', 'Lotus: Temperature');
    assert.equal(new URL(url).searchParams.get('title'), 'Lotus: Temperature');
  });
});

describe('↺ from one of a unit steps down a unit', () => {
  const graph = () => {
    const g = new (customElements.get('mqtt-graph'))();
    g.setUnit = (unit, count) => { g.state.unit = unit; g.state.count = count; };
    return g;
  };
  test('a week becomes six days, a month three weeks', () => {
    const g = graph();
    Object.assign(g.state, { unit: 'W', count: 1 });
    g.graphnavright();
    assert.deepEqual([g.state.unit, g.state.count], ['D', 6]);
    Object.assign(g.state, { unit: 'M', count: 1 });
    g.graphnavright();
    assert.deepEqual([g.state.unit, g.state.count], ['W', 3]);
  });
  test('two weeks becomes one week', () => {
    const g = graph();
    g.loadBuckets = () => {};
    Object.assign(g.state, { unit: 'W', count: 2 });
    g.graphnavright();
    assert.deepEqual([g.state.unit, g.state.count], ['W', 1]);
  });
});
