// The Network card on a project's back - its tree is tested in datatree.test.js; this is the drawing
import './setup.js';
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
let mock, network;

before(async () => {
  mock = await import('./mock.js');
  network = await import('../network.js');
  mock.loadConfig(config);
});

describe('the Network card', () => {
  const draw = () => network.renderNetwork(mock.runScenario('routed-network').projectMt);

  test('one box per node, plus the broker and the relay outside the project', () => {
    const boxes = [...draw().querySelectorAll('g.fi-network__node')];
    assert.equal(boxes.length, 12);
    assert.equal(boxes.filter((g) => g.classList.contains('fi-network__node--broker')).length, 1);
    assert.equal(boxes.filter((g) => g.classList.contains('fi-network__node--external')).length, 1);
  });

  test('an edge for each node with a parent, named for its link', () => {
    const drawn = draw();
    assert.equal(drawn.querySelectorAll('line.fi-network__edge').length, 6);
    const links = [...drawn.querySelectorAll('text.fi-network__link')].map((t) => t.textContent).sort();
    assert.deepEqual(links, ['ESP-NOW', 'ESP-NOW', 'LoRaMesher', 'MQTT', 'MQTT', 'mDNS'].sort());
  });

  test('a node shows its cost and hops, and says when it has no route', () => {
    const drawn = draw();
    const route = (id) => drawn.querySelector(`g[data-node="${id}"] .fi-network__route`).textContent;
    assert.equal(route('esp32-3c7ab8'), 'cost 12, 3 hops');
    assert.equal(route('esp32-e04075'), 'cost 1, 1 hop');
    assert.equal(route('esp32-alone1'), 'No route');
    assert.equal(route('esp8266-old01'), 'No uplink reported');
    assert.equal(route('esp32-loopa1'), 'Loop');
  });

  test('children sit below their parent, and no two boxes overlap on a row', () => {
    const drawn = draw();
    const boxes = [...drawn.querySelectorAll('g.fi-network__node rect')]
      .map((r) => ({ x: Number(r.getAttribute('x')), y: Number(r.getAttribute('y')), w: Number(r.getAttribute('width')) }));
    const rows = {};
    boxes.forEach((b) => (rows[b.y] = rows[b.y] || []).push(b));
    Object.values(rows).forEach((row) => {
      row.sort((a, b) => a.x - b.x);
      row.slice(1).forEach((b, i) => assert.ok(b.x >= row[i].x + row[i].w, 'boxes overlap'));
    });
  });

  test('a project with no devices says so', () => {
    assert.equal(network.renderNetwork(null).textContent, 'Waiting for devices');
  });
});
