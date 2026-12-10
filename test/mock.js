/*
 * Canned MQTT scenarios, replayed into the data tree with no broker.
 *
 * Works unchanged in node (see setup.js) and in a browser (see mock.html), because the only seam
 * it uses is mqtt_deliver - the same call the real client makes for every message it receives.
 */
import { configSet, mqtt_deliver, mqtt_unsubscribe_organization, server_config, setClock,
         MqttTopicOrganization, MqttTopicProject } from '../core.js';

const ORG = 'dev';
const PROJECT = 'lotus';

// One device's worth of messages. `id` is the node id; `groups` maps twig -> payload.
// Values are strings because that is what arrives off the wire.
function device(id, name, twigs, { ota = 'sht30_c3_pico', battery = '3940', wifi = 'shed-ap', project = PROJECT } = {}) {
  const msgs = [[`${ORG}/${project}`, id]]; // Discovery: node id published on the project topic
  const base = `${ORG}/${project}/${id}`;
  msgs.push([`${base}/frugal_iot/name`, name]);
  msgs.push([`${base}/frugal_iot/description`, `${name} - test scenario`]);
  if (ota) msgs.push([`${base}/ota/key`, ota]);
  if (battery) msgs.push([`${base}/battery/battery`, battery]);
  if (wifi) { msgs.push([`${base}/health/wifibars`, '3']); msgs.push([`${base}/health/wifissid`, wifi]); }
  Object.entries(twigs).forEach(([twig, val]) => msgs.push([`${base}/${twig}`, val]));
  return msgs;
}

// A control wired to a sensor and a relay: `wired` parameters arrive on the set path.
function wiring(id, groupId, wires) {
  const base = `${ORG}/${PROJECT}/${id}/set/${groupId}`;
  return Object.entries(wires).map(([leaf, target]) => [`${base}/${leaf}/wired`, target]);
}

const SHT = { 'sht/temperature': '30.142857', 'sht/humidity': '85.1' };
const LED = { 'ledbuiltin/on': 'true', 'ledbuiltin/color': '#22cc44', 'ledbuiltin/brightness': '180' };

// A plausible reading for a topic, so the every-module scenario shows something in every widget
function sampleValue(spec) {
  switch (spec.type) {
    case 'bool':  return 'true';
    case 'int':   return String(Math.round(((spec.min ?? 0) + (spec.max ?? 100)) / 2));
    case 'float':
    case 'exponential': {
      const mid = ((spec.min ?? 0) + (spec.max ?? 100)) / 2;
      return (Math.round(mid * 10) / 10).toString();
    }
    case 'color': return '#3388cc';
    default:      return 'sample';
  }
}

export const scenarios = {
  'one-device': {
    title: 'One device, SHT readings and the built-in LED',
    messages: device('esp8266-fb94bb', 'Greenhouse North', { ...SHT, ...LED }),
  },

  'numbered-instances': {
    // Several probes of one kind on one node. modules.yaml has `soil` but no `soil1`, so every
    // one of these depends on an instance falling back to its base module. `door` is the
    // negative case - `do` is a real module, but "or" is not a valid instance suffix.
    title: 'Numbered and named instances of one module',
    messages: device('esp8266-sectors', 'Several Sectors', {
      'soil/soil': '41',
      'soil1/soil': '12',
      'soil2/soil': '34',
      'soil_north/soil': '56',
      'door/soil': '78',
    }),
  },

  'no-readings': {
    title: 'Device discovered but silent - no readings yet',
    messages: [[`${ORG}/${PROJECT}`, 'esp8266-newborn']],
  },

  'default-front': {
    // No devices.yaml entry matches "workbench_c3", so the default ordering applies - and two
    // temperature sources exercise the label-collision rule
    title: 'Unconfigured device (default front) with two temperature sources',
    messages: device('esp8266-two-temps', 'Two Temperatures', {
      ...SHT,
      'ds18b20/ds18b20': '18.3',
      'soil/soil': '38',
      'relay/on': 'true',
    }, { ota: 'workbench_c3' }),
  },

  'one-module-many-readings': {
    // A real BME680 device (dev/lotus/esp32-accb20): four readings, all from one module. It showed
    // two of them on the summary while three chip slots sat empty - see CARDS_UX.md D-51.
    title: 'One module reporting four readings (BME680)',
    messages: device('esp32-accb20', 'BME680', {
      'bme680/temperature': '18.4',
      'bme680/humidity': '68.8',
      'bme680/pressure': '1022.3',
      'bme680/gas': '58.6',
    }, { ota: 'temp_supermini-4x', battery: null }),
  },

  'out-of-range': {
    // temperature is 0..50 and humidity 0..100 in topics.yaml, so one is far below its range and
    // the other above it - the two ends look different and both need checking
    title: 'Readings below and above their declared min/max',
    messages: device('esp8266-broken', 'Broken Probe', { 'sht/temperature': '-999', 'sht/humidity': '118.4' }),
  },

  'control-wired': {
    title: 'Control wired to a local sensor, driving a local relay',
    messages: [
      ...device('esp8266-fb94bb', 'Greenhouse North', {
        ...SHT,
        'relay/on': 'true',
        'controlhysteresis/now': '30.1',
        'controlhysteresis/limit': '32',
        'controlhysteresis/greater': 'true',
        'controlhysteresis/hysteresis': '3',
        'controlhysteresis/out': 'true',
      }),
      ...wiring('esp8266-fb94bb', 'controlhysteresis', {
        now: `${ORG}/${PROJECT}/esp8266-fb94bb/sht/temperature`,
        out: `${ORG}/${PROJECT}/esp8266-fb94bb/set/relay/on`,
      }),
    ],
  },

  'control-unwired': {
    title: 'Control present but nothing wired to it',
    messages: device('esp8266-fb94bb', 'Greenhouse North', {
      ...SHT,
      'controlhysteresis/limit': '32',
      'controlhysteresis/greater': 'true',
    }),
  },

  'display-control': {
    // A control that is not hysteresis-shaped: two inputs wired to another node, one output to the LCD
    title: 'An LCD display control wired to another node',
    messages: [
      ...device('esp32-48ed20', 'LCD', { 'control_lcd_ht/temperature': '21.5', 'control_lcd_ht/humidity': '60' },
        { ota: 'lcd_ht_supermini' }),
      ...wiring('esp32-48ed20', 'control_lcd_ht', {
        temperature: `${ORG}/${PROJECT}/esp32-784702/sht/temperature`,
        humidity: `${ORG}/${PROJECT}/esp32-784702/sht/humidity`,
      }),
    ],
  },

  'unknown-module': {
    // Nothing in modules.yaml declares 'quantumflux' - it must still reach the back of the card,
    // because that is what someone adding a module needs to see
    title: 'A module absent from modules.yaml',
    messages: device('esp8266-odd', 'Odd Device', { 'quantumflux/spin': '42', 'quantumflux/charm': 'up' }),
  },

  'module-no-data': {
    // The group exists, because one of its topics reported and the rest come from the template -
    // so humidity has a row and no value. Distinct from a device that has said nothing at all.
    title: 'A module present but one of its readings never arrives',
    messages: device('esp8266-halfsht', 'Half an SHT', { 'sht/temperature': '24.5' }),
  },

  'graph-history': {
    // A run of readings spread over a day, so a graph has something to draw. The third element of a
    // message is when it arrived: the clock is set to it before delivery, which is why timestamps go
    // through nowMs rather than Date.now.
    title: 'One device with a day of readings, for the graph',
    messages: () => {
      const id = 'esp8266-history';
      const base = `${ORG}/${PROJECT}/${id}`;
      const start = 1800000000000 - (24 * 3600 * 1000);
      const msgs = [[`${ORG}/${PROJECT}`, id, start],
                    [`${base}/frugal_iot/name`, 'A Day of Readings', start],
                    [`${base}/ota/key`, 'sht30_c3_pico', start]];
      for (let i = 0; i < 144; i++) {                    // every ten minutes for a day
        const at = start + (i * 600000);
        const t = 18 + (8 * Math.sin((i / 144) * 2 * Math.PI)); // a daily swing
        msgs.push([`${base}/sht/temperature`, t.toFixed(2), at]);
        msgs.push([`${base}/sht/humidity`, (70 - (t - 18) * 2).toFixed(1), at]);
        msgs.push([`${base}/battery/battery`, String(4100 - i), at]);
      }
      return msgs;
    },
  },

  'located-devices': {
    // For the map: two pins close enough to cluster, a GPS that overrides a set location, a GPS that
    // has lost its fix and so falls back to one, an offline device, and one with no location at all.
    // Timed relative to when it runs, so the offline one is offline in a browser as well as in a test.
    title: 'Devices with locations, for the map',
    messages: () => {
      const now = Date.now();
      const at = (when, msgs) => msgs.map(([topic, payload]) => [topic, payload, when]);
      const located = (id, name, location, twigs = {}) =>
        device(id, name, { 'frugal_iot/location': location, ...SHT, ...twigs });
      return [
        ...at(now - (6 * 3600 * 1000), located('esp8266-farfield', 'Far Field', '-6.220000,106.860000')),
        ...at(now, [
          ...located('esp8266-north', 'Greenhouse North', '-6.208800,106.845600'),
          ...located('esp8266-south', 'Greenhouse South', '-6.208850,106.845650'),
          ...located('esp8266-pump', 'Pump House', '-6.212000,106.850000', { 'relay/on': 'true' }),
          ...located('esp32-tractor', 'Tractor', '-6.200000,106.800000', {
            'gps/latitude': '-6.215000', 'gps/longitude': '106.842000', 'gps/satellites': '7' }),
          ...located('esp32-shed', 'Shed (no GPS fix)', '-6.210500,106.847000', {
            'gps/latitude': '0', 'gps/longitude': '0', 'gps/satellites': '0' }),
          ...device('esp8266-workbench', 'Workbench', SHT),
        ]),
      ];
    },
  },

  'routed-network': {
    // Network routing: the hardware chain of 2026-12-10 - a gateway on MQTT, a LoRa node below it,
    // a C3 below that over mDNS, an ESP-NOW leaf below the C3 - plus a second MQTT node, a node
    // under a relay that is not in this project, one with no route, and a stale pair pointing at
    // each other (retained values from before a move).
    title: 'Devices routed through each other, for the Network card',
    messages: () => {
      const route = (uplink, cost, hops) => ({ 'frugal_iot/uplink': uplink, 'frugal_iot/cost': cost, 'frugal_iot/hops': hops });
      return [
        ...device('esp32-e04075', 'Gateway A', route('MQTT frugaliot.naturalinnovation.org', '1', '1')),
        ...device('esp32-60f075', 'LoRa D', route('LoRaMesher esp32-e04075', '11', '2')),
        ...device('esp32-3c7ab8', 'C3 peer', route('mDNS esp32-60f075', '12', '3')),
        ...device('esp32-leaf01', 'Leaf', route('ESP-NOW esp32-3c7ab8', '14', '4')),
        ...device('esp32-office', 'Office', route('MQTT frugaliot.naturalinnovation.org', '1', '1')),
        ...device('esp32-stray1', 'Stray', route('ESP-NOW esp32-elsewhere', '3', '2')),
        ...device('esp32-alone1', 'Alone', route('none', '255', '0')),
        ...device('esp32-loopa1', 'Loop A', route('ESP-NOW esp32-loopb1', '5', '3')),
        ...device('esp32-loopb1', 'Loop B', route('ESP-NOW esp32-loopa1', '7', '4')),
        ...device('esp8266-old01', 'Old firmware', SHT),
      ];
    },
  },

  'located-organization': {
    // For the organization map: located-devices, and a second project some way off with its own pins.
    // Only the organization view shows the second project - a project page sees its own devices.
    title: 'Located devices in two projects, for the organization map',
    messages: () => [
      ...messagesOf('located-devices'),
      ...device('esp8266-paddy1', 'Paddy 1', { 'frugal_iot/location': '-6.595000,106.790000', ...SHT }, { project: 'ricefield' }),
      ...device('esp8266-paddy2', 'Paddy 2', { 'frugal_iot/location': '-6.597000,106.793000', ...SHT }, { project: 'ricefield' }),
    ],
  },

  'every-device': {
    // One device per devices.yaml entry, each announcing that entry's OTA key, so every configured
    // card layout can be seen at once. Built when it runs, since it reads the schema.
    title: 'One device for every entry in devices.yaml',
    messages: () => {
      const devices = (server_config && server_config.schema && server_config.schema.devices) || {};
      const modules = (server_config && server_config.schema && server_config.schema.modules) || {};
      const topics = (server_config && server_config.schema && server_config.schema.topics) || {};
      const msgs = [];
      Object.keys(devices).sort().forEach((key) => {
        const id = `esp8266-${key}`;
        const base = `${ORG}/${PROJECT}/${id}`;
        msgs.push([`${ORG}/${PROJECT}`, id]);
        msgs.push([`${base}/frugal_iot/name`, key]);
        msgs.push([`${base}/ota/key`, `${key}_c3_pico`]);   // matches the entry by prefix
        msgs.push([`${base}/battery/battery`, '3940']);
        const entry = devices[key];
        const wanted = [...(entry.front || []), ...(entry.summary || [])];
        [...new Set(wanted)].forEach((e) => {
          const [groupId, leaf] = e.split('/');
          const module = modules[groupId];
          if (!module) return;
          // A bare module id is a control: give it every leaf, and wire its output so it is not idle
          const leaves = leaf ? [leaf] : (module.topics || []).map((t) => t.leaf);
          leaves.forEach((l) => {
            const t = (module.topics || []).find((x) => x.leaf === l) || {};
            msgs.push([`${base}/${groupId}/${l}`, sampleValue({ ...(topics[t.leaf_from || l] || {}), ...t })]);
          });
          if (!leaf && leaves.includes('out')) {
            msgs.push([`${base}/set/${groupId}/out/wired`, `${base}/set/relay/on`]);
          }
        });
      });
      return msgs;
    },
  },

  'every-module': {
    // Every module in the schema at once, alphabetically: ugly on purpose, so every sensor and
    // control can be eyeballed in one pass. Built when the scenario runs, since it needs the schema.
    title: 'Every module in the schema (for scanning, not for looking at)',
    messages: () => {
      const modules = (server_config && server_config.schema && server_config.schema.modules) || {};
      const topics = (server_config && server_config.schema && server_config.schema.topics) || {};
      const id = 'esp8266-everything';
      const msgs = [[`${ORG}/${PROJECT}`, id], [`${ORG}/${PROJECT}/${id}/frugal_iot/name`, 'Everything']];
      Object.keys(modules).sort().forEach((groupId) => {
        (modules[groupId].topics || []).forEach((t) => {
          const spec = { ...(topics[t.leaf_from || t.leaf] || {}), ...t };
          msgs.push([`${ORG}/${PROJECT}/${id}/${groupId}/${t.leaf}`, sampleValue(spec)]);
        });
      });
      return msgs;
    },
  },

  'mixed-sensors': {
    // The agri entry in devices.yaml declares soil and ds18b20 ahead of the SHT
    title: 'Soil, DS18B20 and SHT, ordered by the agri devices.yaml entry',
    messages: device('esp8266-agri', 'Bed 3', {
      ...SHT,
      'ds18b20/ds18b20': '18.3',
      'soil/soil': '38',
    }, { ota: 'agri_d1_mini' }),
  },
};

// `manual` is still absent: the node implements it in examples/sonoff, but no module declares it,
// so nothing arrives on that topic. See CARDS_UX.md L-2.

export function loadConfig(config) {
  configSet(config);
}

// A scenario's messages, built on demand if it needs the schema to construct them
export function messagesOf(name) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`No such scenario: ${name}`);
  return (typeof scenario.messages === 'function') ? scenario.messages() : scenario.messages;
}

// Freeze "now" so status (live / stale / offline) can be tested without waiting for it.
// setNow(null) hands the clock back to Date.now.
export function setNow(t) {
  setClock(t === null ? null : () => t);
}

// Build a project data tree and replay a scenario into it.
// Returns { projectMt }.
export function runScenario(name, { at = null } = {}) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`No such scenario: ${name}`);
  if (at !== null) setNow(at); // Deliver the whole scenario at one instant
  // Subscriptions are module-level and would otherwise leak between scenarios, delivering one
  // scenario's messages into the previous scenario's tree.
  mqtt_unsubscribe_organization(ORG);

  // The cards build their own display from the tree, so nothing needs an element here.
  const projectMt = new MqttTopicProject();
  projectMt.initialize({ type: 'text', twig: `${ORG}/${PROJECT}` });
  projectMt.subscribe();
  // A message may carry the instant it arrived, so a replayed history is spread over real time
  // rather than piling onto one moment
  messagesOf(name).forEach(([topic, payload, when]) => {
    if (when !== undefined) setNow(when);
    mqtt_deliver(topic, payload);
  });
  return { projectMt };
}

// The organization map's tree, with a scenario replayed into it. Returns { organizationMt }.
export function runOrganization(name) {
  mqtt_unsubscribe_organization(ORG);
  const organizationMt = new MqttTopicOrganization(ORG);
  organizationMt.subscribe();
  messagesOf(name).forEach(([topic, payload, when]) => {
    if (when !== undefined) setNow(when);
    mqtt_deliver(topic, payload);
  });
  return { organizationMt };
}

// Deliver one extra message into a scenario already running - a device arriving late, say
export function deliver(topic, payload) {
  mqtt_deliver(topic, payload);
}

export { ORG, PROJECT };
