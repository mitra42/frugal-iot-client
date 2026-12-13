// Data-tree tests: no rendering, no elements. These are the assertions that survive the card work,
// because they are about what the tree holds, not how it looks.
import '../test/setup.js';
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
let mock;

let core;

before(async () => {
  mock = await import('./mock.js');
  core = await import('../core.js');
  mock.loadConfig(config);
});

/*
 * What counts as having heard from a node.
 *
 * Nodes publish almost everything retained, so subscribing replays every last-known value whatever
 * state the node is in. Counting that as contact made a device that died weeks ago read as "live"
 * on any server whose logger had restarted since - the logger only learns lastseen from the
 * non-retained discovery heartbeat, so the nodes with no lastseen are exactly the dead ones.
 */
describe('a retained message is the broker talking, not the node', () => {
  const scenario = () => {
    const { projectMt } = mock.runScenario('one-device');
    return projectMt.nodes['esp8266-fb94bb'];
  };

  test('a replayed value does not make a silent node look live', () => {
    const node = scenario();
    node.lastMessageAt = undefined;          // as it is before anything has been heard
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '21.5', true);
    assert.equal(node.age, null, 'age is unknown, not zero');
    assert.equal(node.status, 'never');
  });

  test('but its value still arrives - the reading is current, the timestamp is not', () => {
    const node = scenario();
    node.lastMessageAt = undefined;
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '23.5', true);
    assert.equal(node.groups.sht.topics.temperature.state.value, 23.5);
  });

  test('a live publish does count', () => {
    // The flag is clear on any delivery to an already-established subscription, so this is what a
    // node actually reporting looks like
    const node = scenario();
    node.lastMessageAt = undefined;
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '21.5', false);
    assert.ok(node.age !== null && node.age < 1000);
    assert.equal(node.status, 'live');
  });

  test('config.json lastseen is what fills the gap for a node we have not heard', () => {
    // The wrapper seeds it from the server's own record, which comes from the discovery heartbeat
    const node = scenario();
    node.lastMessageAt = Date.now() - 60 * 60 * 1000;
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '21.5', true);
    assert.ok(node.age > 59 * 60 * 1000, 'a replay must not reset it to now');
  });
});

describe('discovery', () => {
  test('a node id on the project topic creates a node', () => {
    const { projectMt } = mock.runScenario('one-device');
    assert.deepEqual(Object.keys(projectMt.nodes), ['esp8266-fb94bb']);
  });

  test('a silent device still becomes a node', () => {
    const { projectMt } = mock.runScenario('no-readings');
    assert.equal(Object.keys(projectMt.nodes).length, 1);
    const nodeMt = projectMt.nodes['esp8266-newborn'];
    assert.deepEqual(Object.keys(nodeMt.groups), []);
  });

  test('an announcement is the node speaking, so a node that has just appeared is not "never seen"', () => {
    // Its readings in the same burst arrive before the new node is subscribed, so they come back
    // retained and do not count - the announcement is all there is to go on
    const { projectMt } = mock.runScenario('one-device');
    const node = projectMt.nodes['esp8266-fb94bb'];
    node.lastMessageAt = undefined;
    core.mqtt_deliver('dev/lotus', 'esp8266-fb94bb', false);
    assert.ok(node.age !== null && node.age < 1000);
    assert.equal(node.status, 'live');
  });

  test('a retained announcement does not count, like any other retained message', () => {
    const { projectMt } = mock.runScenario('one-device');
    const node = projectMt.nodes['esp8266-fb94bb'];
    node.lastMessageAt = undefined;
    core.mqtt_deliver('dev/lotus', 'esp8266-fb94bb', true);
    assert.equal(node.status, 'never');
  });

  test('one device arrives for every entry in devices.yaml', () => {
    const { projectMt } = mock.runScenario('every-device');
    assert.equal(Object.keys(projectMt.nodes).length,
      Object.keys(config.schema.devices).length, 'a configured layout with no device to show it');
  });
});

describe('module instances', () => {
  /* modules.yaml describes a module once, but a node can carry several of it - three soil probes,
   * four irrigation sectors. Those publish soil1/soil2/soil3, and the schema should not need a
   * near-duplicate entry for each. See moduleBaseId() in core.js.
   */
  test('a numbered instance gets its base module\'s schema, not "unknown"', () => {
    const { projectMt } = mock.runScenario('numbered-instances');
    const mt = projectMt.nodes['esp8266-sectors'].groups.soil1.topics.soil;
    assert.equal(mt.type, 'int');
    assert.equal(mt.min, 0);
    assert.equal(mt.max, 100);
  });

  test('a numbered instance\'s readings arrive', () => {
    // Regression: soil1 was on the legacy-drop list in topicValueSet, so its values were
    // discarded outright rather than merely displayed without a schema
    const { projectMt } = mock.runScenario('numbered-instances');
    const groups = projectMt.nodes['esp8266-sectors'].groups;
    assert.equal(groups.soil1.topics.soil.state.value, 12);
    assert.equal(groups.soil2.topics.soil.state.value, 34);
  });

  test('instances are named apart', () => {
    const { projectMt } = mock.runScenario('numbered-instances');
    const groups = projectMt.nodes['esp8266-sectors'].groups;
    assert.equal(groups.soil.name, 'Soil', 'an exact match keeps the plain name');
    assert.equal(groups.soil1.name, 'Soil 1');
    assert.equal(groups.soil_north.name, 'Soil north');
  });

  test('a bare-word suffix does not resolve - "door" is not an instance of "do"', () => {
    const { projectMt } = mock.runScenario('numbered-instances');
    const door = projectMt.nodes['esp8266-sectors'].groups.door;
    assert.equal(door.name, 'door', 'no module template, so the raw id stands in');
    assert.equal(door.topics.do, undefined,
      'and the "do" module\'s topics were not created for it');
    // The leaf itself still picks up topics.yaml metadata by its own name, which is the
    // pre-existing unknown-module path and not part of module resolution
    assert.equal(door.topics.soil.state.value, 78, 'the reading still arrives');
  });

  describe('moduleBaseId', () => {
    test('exact match wins over any prefix', () => {
      assert.equal(core.moduleBaseId('soil'), 'soil');
    });
    test('digits and separators are instance suffixes', () => {
      assert.equal(core.moduleBaseId('soil1'), 'soil');
      assert.equal(core.moduleBaseId('soil12'), 'soil');
      assert.equal(core.moduleBaseId('soil_north'), 'soil');
      assert.equal(core.moduleBaseId('soil-2'), 'soil');
    });
    test('a bare word is not', () => {
      assert.equal(core.moduleBaseId('door'), null, '"do" must not swallow "door"');
      assert.equal(core.moduleBaseId('soilmoisture'), null);
    });
    test('an unknown module stays unknown', () => {
      assert.equal(core.moduleBaseId('nosuchthing'), null);
    });
    test('the longest prefix wins', () => {
      // `soilmodbus` is a real module on other branches and starts with `soil`, which is exactly
      // the case a shortest-match rule would get wrong
      const extended = JSON.parse(JSON.stringify(config));
      extended.schema.modules.soilmodbus = { name: 'Soil Probe', topics: [{ leaf: 'humidity' }] };
      mock.loadConfig(extended);
      try {
        assert.equal(core.moduleBaseId('soilmodbus1'), 'soilmodbus');
        assert.equal(core.moduleBaseId('soil1'), 'soil');
      } finally {
        mock.loadConfig(config); // Config is module-level state - do not leak it to later tests
      }
    });
  });
});

describe('routing', () => {
  test('values reach the right leaf topic', () => {
    const { projectMt } = mock.runScenario('one-device');
    const nodeMt = projectMt.nodes['esp8266-fb94bb'];
    assert.equal(nodeMt.groups.sht.topics.temperature.state.value, 30.142857);
    assert.equal(nodeMt.groups.sht.topics.humidity.state.value, 85.1);
  });

  test('schema metadata is attached from topics.yaml', () => {
    const { projectMt } = mock.runScenario('one-device');
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    assert.equal(mt.type, 'float');
    assert.equal(mt.display, 'bar');
    assert.equal(mt.min, 0);
    assert.equal(mt.max, 50);
    assert.equal(mt.units, 'Cel');
  });

  test('topicPath and topicSetPath are built from the tree', () => {
    const { projectMt } = mock.runScenario('one-device');
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    assert.equal(mt.topicPath, 'dev/lotus/esp8266-fb94bb/sht/temperature');
    assert.equal(mt.topicSetPath, 'dev/lotus/esp8266-fb94bb/set/sht/temperature');
  });

  test('findTopic normalises the set path back to the read path', () => {
    const { projectMt } = mock.runScenario('one-device');
    const viaRead = projectMt.findTopic('dev/lotus/esp8266-fb94bb/sht/temperature');
    const viaSet = projectMt.findTopic('dev/lotus/esp8266-fb94bb/set/sht/temperature');
    assert.ok(viaRead);
    assert.equal(viaRead, viaSet);
  });
});

describe('schema fields the cards will need', () => {
  test('width reaches the topic, and implies the decimals the card will show', () => {
    const { projectMt } = mock.runScenario('one-device');
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    assert.equal(mt.width, 4);
    // decimals = width - intWidth - 1, intWidth from min/max so it does not move with the value
    const intWidth = Math.max(String(Math.trunc(mt.min)).length, String(Math.trunc(mt.max)).length);
    assert.equal(Math.max(0, mt.width - intWidth - 1), 1); // 30.142857 -> "30.1"
  });

  test('every float and exponential topic in the schema declares a width', () => {
    const missing = Object.entries(config.schema.topics)
      .filter(([, t]) => ['float', 'exponential'].includes(t.type) && t.width === undefined)
      .map(([k]) => k);
    assert.deepEqual(missing, []);
  });

  test('no width can be too small for its own range', () => {
    const bad = Object.entries(config.schema.topics)
      .filter(([, t]) => t.width !== undefined)
      .filter(([, t]) => t.width < Math.max(String(Math.trunc(t.min ?? 0)).length, String(Math.trunc(t.max ?? 0)).length))
      .map(([k]) => k);
    assert.deepEqual(bad, []);
  });

  test('devices.yaml entries only name modules and leaves that exist', () => {
    const bad = [];
    for (const [key, d] of Object.entries(config.schema.devices)) {
      for (const entry of [...(d.front || []), ...(d.summary || [])]) {
        const [mod, leaf] = entry.split('/');
        const m = config.schema.modules[mod];
        if (!m) bad.push(`${key}: no module ${mod}`);
        else if (leaf && !(m.topics || []).some((t) => t.leaf === leaf)) bad.push(`${key}: ${mod} has no ${leaf}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  test('units are present on the topics whose values are dimensioned', () => {
    const mt = mock.runScenario('one-device').projectMt
      .nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    assert.equal(mt.units, 'Cel'); // a SenML code - the card maps it to °C, see CARDS_UX.md 4.5
  });
});

describe('naming', () => {
  test('usableName prefers the published name over the node id', () => {
    const { projectMt } = mock.runScenario('one-device');
    const nodeMt = projectMt.nodes['esp8266-fb94bb'];
    assert.equal(nodeMt.groups.frugal_iot.topics.name.state.value, 'Greenhouse North');
  });

  test('a leaf usableName combines group and topic names', () => {
    const { projectMt } = mock.runScenario('one-device');
    const mt = projectMt.nodes['esp8266-fb94bb'].groups.sht.topics.temperature;
    assert.equal(mt.usableName, 'SHT:Temperature');
  });
});

describe('controls and wiring', () => {
  test('a wired control resolves its source topic', () => {
    const { projectMt } = mock.runScenario('control-wired');
    const nodeMt = projectMt.nodes['esp8266-fb94bb'];
    const nowMt = nodeMt.groups.controlhysteresis.topics.now;
    assert.equal(nowMt.wired, 'dev/lotus/esp8266-fb94bb/sht/temperature');
    assert.equal(nowMt.wiredTopic, nodeMt.groups.sht.topics.temperature);
  });

  test('a wired path the node publishes on its read path is a parameter, not a value', () => {
    const { projectMt } = mock.runScenario('control-wired');
    const groupMt = projectMt.nodes['esp8266-fb94bb'].groups.controlhysteresis;
    mock.deliver('dev/lotus/esp8266-fb94bb/controlhysteresis/out/wired', 'dev/lotus/esp8266-fb94bb/set/relay/on');
    assert.equal(groupMt.state.out_wired, 'dev/lotus/esp8266-fb94bb/set/relay/on');
    assert.equal(groupMt.topics.out.wired, 'dev/lotus/esp8266-fb94bb/set/relay/on');
    assert.equal(typeof groupMt.summaryShort(), 'string');
  });

  test('an unwired control has no wiredTopic', () => {
    const { projectMt } = mock.runScenario('control-unwired');
    const nowMt = projectMt.nodes['esp8266-fb94bb'].groups.controlhysteresis?.topics?.now;
    assert.equal(nowMt && nowMt.wiredTopic, undefined);
  });

  test('controlGroups finds the control module', () => {
    const { projectMt } = mock.runScenario('control-wired');
    const nodeMt = projectMt.nodes['esp8266-fb94bb'];
    assert.deepEqual(Object.keys(nodeMt.controlGroups), ['controlhysteresis']);
  });

  test('controlGroupList spans the project', () => {
    const { projectMt } = mock.runScenario('control-wired');
    assert.equal(projectMt.controlGroupList.length, 1);
    assert.equal(projectMt.controlGroupList[0].groupId, 'controlhysteresis');
  });
});

describe('two temperature sources', () => {
  test('both are present under their own modules', () => {
    const { projectMt } = mock.runScenario('mixed-sensors');
    const nodeMt = projectMt.nodes['esp8266-agri'];
    assert.equal(nodeMt.groups.sht.topics.temperature.state.value, 30.142857);
    assert.equal(nodeMt.groups.ds18b20.topics.ds18b20.state.value, 18.3);
  });

  test('the module names are what disambiguates them', () => {
    const { projectMt } = mock.runScenario('mixed-sensors');
    const nodeMt = projectMt.nodes['esp8266-agri'];
    assert.equal(nodeMt.groups.sht.state.name, 'SHT');
    assert.equal(nodeMt.groups.ds18b20.state.name, 'Soil Temperature');
  });
});

/*
 * Seeding "last seen" from config.json.
 *
 * The server knows when it last saw each node - from the non-retained discovery heartbeat - and
 * puts it in config.json. The wrapper uses that as its starting point, which is the only thing
 * that tells a browser anything about a node that has not spoken since the page loaded. Load
 * bearing since a retained delivery stopped counting as contact, and previously easy to lose: the
 * seed is skipped if anything has already been heard, so a retained flood arriving first would
 * silently replace an hour-old timestamp with "now".
 *
 * appender() is called directly rather than by appending the element: connectedCallback fetches
 * /config.json unconditionally and there is no server here. Everything below it is the real path.
 */
describe('last seen, taken from config.json', () => {
  const AN_HOUR = 60 * 60 * 1000;

  const wrapperFor = (isoSeen) => {
    const cfg = JSON.parse(JSON.stringify(config));
    cfg.organizations.dev.projects.lotus.nodes = { 'esp8266-fb94bb': { lastseen: isoSeen } };
    core.configSet(cfg);
    core.mqtt_unsubscribe_organization('dev');   // module-level, so it leaks between tests
    const w = document.createElement('mqtt-wrapper');
    w.setAttribute('organization', 'dev');
    w.setAttribute('project', 'lotus');
    w.appender();
    return w;
  };
  const tidy = () => { core.mqtt_unsubscribe_organization('dev'); core.configSet(config); };

  test('a node nobody has heard from still shows when the server last saw it', () => {
    const w = wrapperFor(new Date(Date.now() - AN_HOUR).toISOString());
    const node = w.projectMt && w.projectMt.nodes['esp8266-fb94bb'];
    assert.ok(node, 'the node should exist from the config alone');
    assert.ok(node.age >= AN_HOUR - 5000 && node.age <= AN_HOUR + 5000, `age was ${node.age}`);
    assert.equal(node.status, 'offline');   // an hour with nothing heard, not "live"
    tidy();
  });

  test('and a replayed retained value does not overwrite it', () => {
    const w = wrapperFor(new Date(Date.now() - AN_HOUR).toISOString());
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '21.5', true);
    const node = w.projectMt.nodes['esp8266-fb94bb'];
    assert.ok(node.age > AN_HOUR - 5000, `a replay reset it to ${node.age}`);
    assert.equal(node.groups.sht.topics.temperature.state.value, 21.5, 'the value still arrives');
    tidy();
  });

  test('a live publish does replace it, because that is real contact', () => {
    const w = wrapperFor(new Date(Date.now() - AN_HOUR).toISOString());
    core.mqtt_deliver('dev/lotus/esp8266-fb94bb/sht/temperature', '21.5', false);
    assert.ok(w.projectMt.nodes['esp8266-fb94bb'].age < 5000);
    tidy();
  });
});

// What the map reads: MAPPING_PLAN.md M-2 (the payload) and M-3 (GPS against a set location)
describe('location', () => {
  const locationAfter = (payload) => {
    const { projectMt } = mock.runScenario('one-device');
    mock.deliver('dev/lotus/esp8266-fb94bb/frugal_iot/location', payload);
    return projectMt.nodes['esp8266-fb94bb'].location;
  };

  test('a set location is parsed from one "lat,lon" payload', () => {
    assert.deepEqual(locationAfter('-6.208800,106.845600'), { lat: -6.2088, lon: 106.8456, source: 'set' });
  });

  test('spaces around the comma are allowed', () => {
    assert.deepEqual(locationAfter(' -6.2088 , 106.8456 '), { lat: -6.2088, lon: 106.8456, source: 'set' });
  });

  test('empty, malformed and out-of-range payloads are no location', () => {
    for (const payload of ['', '-6.2088', '-6.2088,', ',106.8', 'here', '1,2,3', '91,0', '0,181']) {
      assert.equal(locationAfter(payload), null, `"${payload}"`);
    }
  });

  test('a device that has never been given one has none', () => {
    const { projectMt } = mock.runScenario('one-device');
    assert.equal(projectMt.nodes['esp8266-fb94bb'].location, null);
  });

  test('a GPS with a fix wins over a set location', () => {
    const { projectMt } = mock.runScenario('located-devices');
    assert.deepEqual(projectMt.nodes['esp32-tractor'].location, { lat: -6.215, lon: 106.842, source: 'gps' });
  });

  test('a GPS with no fix falls back to the set location', () => {
    const { projectMt } = mock.runScenario('located-devices');
    assert.deepEqual(projectMt.nodes['esp32-shed'].location, { lat: -6.2105, lon: 106.847, source: 'set' });
  });

  test('locatedNodes leaves out a device with no location', () => {
    const { projectMt } = mock.runScenario('located-devices');
    const ids = projectMt.locatedNodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['esp32-shed', 'esp32-tractor', 'esp8266-farfield', 'esp8266-north', 'esp8266-pump', 'esp8266-south']);
  });

  test('an offline device keeps its pin', () => {
    const { projectMt } = mock.runScenario('located-devices');
    const farMt = projectMt.nodes['esp8266-farfield'];
    assert.equal(farMt.status, 'offline');
    assert.ok(projectMt.locatedNodes.includes(farMt));
  });

  test('locationBounds spans every located device', () => {
    const { projectMt } = mock.runScenario('located-devices');
    assert.deepEqual(projectMt.locationBounds, { south: -6.22, west: 106.842, north: -6.2088, east: 106.86 });
  });

  test('locationBounds is null when nothing is located', () => {
    const { projectMt } = mock.runScenario('one-device');
    assert.equal(projectMt.locationBounds, null);
  });

  test('the payload has six decimals, as gps publishes', () => {
    assert.equal(core.locationPayload(-6.2088, 106.8456), '-6.208800,106.845600');
    assert.deepEqual(core.locationPayload(1 / 3, -2 / 3), '0.333333,-0.666667');
  });

  // The browser hears its own set/, which changes the value at once - so pending cannot be read off it
  test('pending lasts from a publish until something arrives on the read path', () => {
    const { projectMt } = mock.runScenario('one-device');
    const locationMt = projectMt.nodes['esp8266-fb94bb'].locationMt;
    core.setMqttClient({ connected: false, publish: () => {} });
    assert.equal(locationMt.pending, false);
    locationMt.publish('-6.2,106.8');
    assert.equal(locationMt.pending, true);
    mock.deliver('dev/lotus/esp8266-fb94bb/set/frugal_iot/location', '-6.2,106.8');
    assert.equal(locationMt.pending, true, 'our own set coming back is not the node answering');
    assert.deepEqual(projectMt.nodes['esp8266-fb94bb'].location, { lat: -6.2, lon: 106.8, source: 'set' });
    mock.deliver('dev/lotus/esp8266-fb94bb/frugal_iot/location', '-6.2,106.8');
    assert.equal(locationMt.pending, false);
    core.setMqttClient(undefined);
  });
});

// The Network card's tree, from each node's frugal_iot/uplink - see MqttTopicProject.routeTree
describe('the route tree', () => {
  const tree = () => mock.runScenario('routed-network').projectMt.routeTree;
  const find = (list, id) => {
    for (const e of list) {
      if (e.id === id) return e;
      const f = find(e.children, id);
      if (f) return f;
    }
    return null;
  };

  test('each node is under the node it goes up through, across links', () => {
    const roots = tree();
    const broker = find(roots, 'frugaliot.naturalinnovation.org');
    assert.equal(broker.kind, 'broker');
    assert.deepEqual(broker.children.map((e) => e.id), ['esp32-e04075', 'esp32-office']);
    const gateway = find(roots, 'esp32-e04075');
    assert.deepEqual(gateway.children.map((e) => [e.id, e.link]), [['esp32-60f075', 'LoRaMesher']]);
    assert.deepEqual(find(roots, 'esp32-60f075').children.map((e) => [e.id, e.link]), [['esp32-3c7ab8', 'mDNS']]);
    assert.deepEqual(find(roots, 'esp32-3c7ab8').children.map((e) => [e.id, e.link]), [['esp32-leaf01', 'ESP-NOW']]);
  });

  test('cost and hops come with each node', () => {
    const leaf = find(tree(), 'esp32-leaf01');
    assert.equal(Number(leaf.cost), 14);
    assert.equal(Number(leaf.hops), 4);
  });

  test('a parent that is not a node of this project is shown, as itself', () => {
    const outside = find(tree(), 'esp32-elsewhere');
    assert.equal(outside.kind, 'external');
    assert.deepEqual(outside.children.map((e) => e.id), ['esp32-stray1']);
  });

  test('a node with no uplink, or firmware that reports none, is a root of its own', () => {
    const roots = tree();
    assert.ok(roots.some((e) => e.id === 'esp32-alone1'));
    const old = roots.find((e) => e.id === 'esp8266-old01');
    assert.ok(old, 'old firmware is still shown');
    assert.equal(old.cost, null);
  });

  test('a loop in stale values does not hang or hide the nodes in it', () => {
    const roots = tree();
    const loopers = roots.filter((e) => e.loop).map((e) => e.id).sort();
    assert.deepEqual(loopers, ['esp32-loopa1', 'esp32-loopb1']);
  });

  test('every node appears exactly once', () => {
    const ids = [];
    const walk = (list) => list.forEach((e) => { if (e.kind === 'node') ids.push(e.id); walk(e.children); });
    walk(tree());
    assert.equal(ids.length, new Set(ids).size);
    assert.equal(ids.length, 10);
  });
});

// set/ is published QoS 1, never retained - the schema's retain: true (description, name, control*)
// used to be copied over that by initialize(), leaving retained set/ messages on the broker
describe('set/ publishes are never retained', () => {
  test('a schema retain: true does not reach the topic', () => {
    const mt = new core.MqttTopic();
    mt.initialize({ leaf: 'description', type: 'text', rw: 'w', retain: true });
    assert.equal(mt.retain, false);
    assert.equal(mt.qos, 1);
  });
});
