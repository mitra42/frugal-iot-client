// map.html (mappage.js): from the page's URL to its two requests, and from what comes back to what each
// pin shows and where. Leaflet never loads in jsdom, so the map itself is not drawn here.
import './setup.js';
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
let mp;
const H = 3600000;

before(async () => {
  const mock = await import('./mock.js');
  mock.loadConfig(config);
  mp = await import('../mappage.js');
});

describe('the page URL', () => {
  test('a map always has a bucket, and asks for count so the whole period can be weighed', () => {
    const p = mp.mapParams('?device=dev/lotus/+/sht/temperature&from=2026-11-01&tz=Asia/Kolkata');
    assert.equal(p.bucket, '1h');
    assert.equal(p.bucketMs, H);
    assert.equal(p.agg, 'mean');
    assert.equal(new URL(mp.mapDataUrl(p), 'https://x').searchParams.get('agg'), 'mean,min,max,count');
    assert.equal(mp.mapParams('?device=a/b/c&bucket=1d&agg=max').bucket, '1d');
    assert.equal(mp.mapParams('?device=a/b/c&agg=max').agg, 'max');
    assert.equal(mp.mapParams('?device=a/b/c&agg=sum').agg, 'mean');
  });
  test('locations for the nodes the readings came from, over the same time', () => {
    const p = mp.mapParams('?device=dev/lotus/+&from=2026-11-01&bucket=1d&tz=UTC');
    const url = new URL(mp.locationsUrl(['dev/lotus/a', 'dev/lotus/b'], p), 'https://x');
    assert.equal(url.pathname, '/api/locations');
    assert.equal(url.searchParams.get('node'), 'dev/lotus/a,dev/lotus/b');
    assert.equal(url.searchParams.get('bucket'), '1d');
  });
});

describe('values', () => {
  // a has two hours; b only the second
  const series = [
    { node: 'dev/lotus/a', module: 'sht', field: 'temperature',
      mean: [{ t: 0, v: 20 }, { t: H, v: 30 }], min: [{ t: 0, v: 18 }, { t: H, v: 25 }],
      max: [{ t: 0, v: 22 }, { t: H, v: 35 }], count: [{ t: 0, v: 3 }, { t: H, v: 1 }] },
    { node: 'dev/lotus/b', module: 'sht', field: 'temperature',
      mean: [{ t: H, v: 10 }], min: [{ t: H, v: 9 }], max: [{ t: H, v: 11 }], count: [{ t: H, v: 2 }] },
    { node: 'dev/lotus/a', module: 'sht', field: 'humidity', mean: [{ t: 0, v: 60 }] },
  ];
  test('fields, and one field\'s buckets per node', () => {
    assert.deepEqual(mp.fieldsOf(series), ['humidity', 'temperature']);
    const byNode = mp.bucketsByNode(series, 'sht/temperature');
    assert.deepEqual([...byNode.keys()], ['dev/lotus/a', 'dev/lotus/b']);
    assert.deepEqual(byNode.get('dev/lotus/a').get(H), { mean: 30, min: 25, max: 35, count: 1 });
    assert.deepEqual(mp.bucketTimes(byNode), [0, H]);
  });
  test('a field is every node\'s, from whichever module it has; each module is a choice too', () => {
    // dev/lotus/+/+/temperature: sht on one node, aht20 and bmp280 on another
    const mixed = [
      { node: 'dev/lotus/s', module: 'sht', field: 'temperature', mean: [{ t: 0, v: 20 }], count: [{ t: 0, v: 9 }] },
      { node: 'dev/lotus/x', module: 'bmp280', field: 'temperature', mean: [{ t: 0, v: 31 }], count: [{ t: 0, v: 2 }] },
      { node: 'dev/lotus/x', module: 'aht20', field: 'temperature', mean: [{ t: 0, v: 30 }], count: [{ t: 0, v: 5 }] },
    ];
    const fields = mp.fieldsOf(mixed);
    assert.deepEqual(fields, ['temperature', 'aht20/temperature', 'bmp280/temperature', 'sht/temperature']);
    const all = mp.bucketsByNode(mixed, 'temperature');
    assert.deepEqual([...all.keys()], ['dev/lotus/s', 'dev/lotus/x']);
    assert.equal(all.get('dev/lotus/x').module, 'aht20', 'two on one node: the one with more readings');
    assert.equal(all.get('dev/lotus/x').get(0).mean, 30);
    const one = mp.bucketsByNode(mixed, 'bmp280/temperature');
    assert.deepEqual([...one.keys()], ['dev/lotus/x']);
    assert.equal(one.get('dev/lotus/x').get(0).mean, 31);
    // what a link asks for
    assert.equal(mp.chooseField(fields, 'bmp280/temperature'), 'bmp280/temperature');
    assert.equal(mp.chooseField(['temperature'], 'sht/temperature'), 'temperature', 'one module: no choice by module');
    assert.equal(mp.chooseField(fields, ''), 'temperature');
  });
  test('the whole period weighs each bucket\'s mean by its count', () => {
    const byNode = mp.bucketsByNode(series, 'sht/temperature');
    assert.deepEqual(mp.valueAt(byNode.get('dev/lotus/a'), null), { mean: 22.5, min: 18, max: 35, count: 4 });
    assert.equal(mp.valueAt(byNode.get('dev/lotus/b'), 0), null, 'b has nothing in the first hour');
  });
  test('one colour scale for the whole period, per aggregate', () => {
    const byNode = mp.bucketsByNode(series, 'sht/temperature');
    assert.deepEqual(mp.scaleRange(byNode, 'mean'), { lo: 10, hi: 30 });
    assert.deepEqual(mp.scaleRange(byNode, 'max'), { lo: 11, hi: 35 });
    const range = { lo: 10, hi: 30 };
    assert.equal(mp.rampColor(10, range), '#2c7bb6');
    assert.equal(mp.rampColor(30, range), '#d7191c');
    assert.equal(mp.rampColor(99, range), '#d7191c', 'past the end is the end');
    assert.equal(mp.rampColor(undefined, range), '#9e9e9e');
    assert.equal(mp.textColorOn('#ffffbf'), '#000');
    assert.equal(mp.textColorOn('#2c7bb6'), '#fff');
  });
  test('a pin\'s text', () => {
    assert.equal(mp.formatValue(123.4), '123');
    assert.equal(mp.formatValue(23.456), '23.5');
    assert.equal(mp.formatValue(1.234), '1.23');
    assert.equal(mp.formatValue(undefined), '–');
  });
});

describe('where', () => {
  const still = { node: 'dev/lotus/a', location: { lat: -8.5, lon: 115.2, source: 'set' } };
  const moving = {
    node: 'dev/lotus/t', location: { lat: -8.0, lon: 115.0, source: 'gps' },
    track: [
      { t: 0, count: 3, lat: -8.51, lon: 115.21, south: -8.52, north: -8.50, west: 115.20, east: 115.22 },
      { t: 2 * H, count: 1, lat: -8.52, lon: 115.22, south: -8.52, north: -8.52, west: 115.22, east: 115.22 },
    ],
  };
  test('a node with no GPS is where it is now, whenever', () => {
    assert.deepEqual(mp.positionAt(still, null), { lat: -8.5, lon: 115.2, source: 'set' });
    assert.deepEqual(mp.positionAt(still, H), { lat: -8.5, lon: 115.2, source: 'set' });
    assert.equal(mp.positionAt({ node: 'x', location: null }, null), null);
  });
  test('a GPS node: its bucket, else where it last was, else where it is now', () => {
    assert.deepEqual(mp.positionAt(moving, 0), { lat: -8.51, lon: 115.21, source: 'gps',
      box: { south: -8.52, north: -8.50, west: 115.20, east: 115.22 } });
    assert.deepEqual(mp.positionAt(moving, H), { lat: -8.51, lon: 115.21, source: 'gps' }, 'no fix that hour');
    assert.deepEqual(mp.positionAt({ ...moving, track: moving.track.slice(1) }, 0), { lat: -8.0, lon: 115.0, source: 'gps' });
  });
  test('the whole period: the count-weighted centre, in a box around all of it', () => {
    const p = mp.positionAt(moving, null);
    assert.ok(Math.abs(p.lat - -8.5125) < 1e-9);
    assert.deepEqual(p.box, { south: -8.52, north: -8.50, west: 115.20, east: 115.22 });
  });
  test('a box is drawn only for real movement, not a GPS\'s wander', () => {
    assert.equal(mp.boxMoved({ south: -8.52, north: -8.50, west: 115.20, east: 115.22 }), true);
    assert.equal(mp.boxMoved({ south: -8.5100, north: -8.5101, west: 115.2, east: 115.2001 }), false);
    assert.equal(mp.boxMoved(undefined), false);
  });
  test('the popup links to that node\'s field on graph.html, over the same time', () => {
    const url = new URL(mp.graphLinkFor('dev/lotus/a', 'sht/temperature',
      { from: '2026-11-01', to: '', bucket: '1h', tz: 'UTC' }), 'https://x/dashboard/');
    assert.equal(url.pathname, '/dashboard/graph.html');
    assert.equal(url.searchParams.get('device'), 'dev/lotus/a/sht/temperature');
    assert.equal(url.searchParams.get('bucket'), '1h');
  });
});

describe('the time shown', () => {
  const tz = 'Asia/Makassar';
  const day = Date.parse('2026-06-17T00:00:00+08:00');
  const dates = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: tz });
  const times = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz });
  test('a day\'s bucket is that one day, not a range up to the next', () => {
    assert.equal(mp.whenText(dates, day, day + 24 * H, 24 * H), 'Jun 17, 2026');
  });
  test('a period of days ends on its last day', () => {
    assert.match(mp.whenText(dates, day, day + 12 * 24 * H, 24 * H), /^Jun 17\s–\s28, 2026$/);
  });
  test('an hour\'s bucket says the date once', () => {
    assert.match(mp.whenText(times, day + 10 * H, day + 11 * H, H), /^Jun 17, 2026, 10:00\s–\s11:00\sAM$/);
  });
});
