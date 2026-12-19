// Notification rules on the cards (frugal-iot-server/docs/NOTIFICATIONS_PLAN.md N-6, N-8b): the
// data tree's rules, the form on a device's back, the project's Notifications card, and the ways a
// card gets opened from elsewhere - a notification's link and the Network card.
import './setup.js';
import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('./fixtures/config.json', import.meta.url), 'utf8'));
const NODE = 'esp8266-fb94bb';
const T = `dev/lotus/${NODE}/sht/temperature`;
const H = `dev/lotus/${NODE}/sht/humidity`;
const R = `dev/lotus/${NODE}/relay/on`;
let mock, notifications;

const rule = (o = {}) => ({
  id: 1, org: 'dev', project: 'lotus', label: '', text: 'Temperature (Greenhouse North) > 30',
  definition: { op: '>', args: [{ topic: T }, 30] }, topics: [T], enabled: true, notify_cleared: false,
  active: false, last_fired: null, may_edit: true, subscribed: true, ...o,
});

// Answers /api/notifications by method and path, and records what was asked
let asked;
let answers;
const realFetch = globalThis.fetch;
function serve(table) {
  asked = [];
  answers = table;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    asked.push({ method, url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    const key = `${method} ${String(url).split('?')[0]}`;
    const answer = answers[key];
    if (!answer) return new Response(JSON.stringify({ error: `nothing for ${key}` }), { status: 404 });
    const [status, body] = (typeof answer === 'function') ? answer(init) : answer;
    return new Response(JSON.stringify(body), { status });
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

before(async () => {
  mock = await import('./mock.js');
  await import('../cards.js');
  await import('../widgets.js');
  await import('../graph.js');
  notifications = await import('../notifications.js');
  mock.loadConfig(config);
});
beforeEach(() => { try { localStorage.clear(); } catch (e) { /* none */ } });
afterEach(() => { globalThis.fetch = realFetch; document.body.innerHTML = ''; });

function backOf(scenario, rules = []) {
  const { projectMt } = mock.runScenario(scenario);
  projectMt.setNotifications(rules);
  const card = document.createElement('mqtt-devicecard');
  card.mt = projectMt.nodes[NODE];
  card.setAttribute('mode', 'back');
  document.body.append(card);
  return { card, projectMt, nodeMt: projectMt.nodes[NODE], rules: card.querySelector('mqtt-noderules') };
}

describe('on the data tree', () => {
  test('a device has the rules that read it, and a rule on two devices is on both', () => {
    const { projectMt } = mock.runScenario('routed-network');
    const [a, b] = Object.keys(projectMt.nodes);
    const pathOf = (id) => `dev/lotus/${id}/sht/temperature`;
    projectMt.setNotifications([
      rule({ id: 1, topics: [pathOf(a)] }),
      rule({ id: 2, topics: [pathOf(a), pathOf(b)] }),
    ]);
    assert.deepEqual(projectMt.nodes[a].notifications.map((r) => r.id), [1, 2]);
    assert.deepEqual(projectMt.nodes[b].notifications.map((r) => r.id), [2]);
  });

  test('a node id that begins another is not mistaken for it', () => {
    const { projectMt } = mock.runScenario('one-device');
    projectMt.setNotifications([rule({ topics: [`dev/lotus/${NODE}x/sht/temperature`] })]);
    assert.deepEqual(projectMt.nodes[NODE].notifications, []);
  });

  test('setting them tells the page', () => {
    const { projectMt } = mock.runScenario('one-device');
    let heard = null;
    const listen = (e) => { heard = e.detail.projectMt; };
    document.addEventListener('frugaliot:notificationschanged', listen);
    projectMt.setNotifications([rule()]);
    document.removeEventListener('frugaliot:notificationschanged', listen);
    assert.equal(heard, projectMt);
  });

  test('fetched for the project, by organization and project', async () => {
    serve({ 'GET /api/notifications': [200, [rule()]] });
    const { projectMt } = mock.runScenario('one-device');
    await projectMt.fetchNotifications();
    assert.equal(asked[0].url, '/api/notifications?org=dev&project=lotus');
    assert.equal(projectMt.notifications.length, 1);
  });

  test('a server without notifications leaves none, rather than failing', async () => {
    serve({});
    const { projectMt } = mock.runScenario('one-device');
    await projectMt.fetchNotifications();
    assert.deepEqual(projectMt.notifications, []);
  });

  test('the readings offered: sensors first, then battery and signal, then on/off; never routing or settings', () => {
    const { projectMt } = mock.runScenario('control-wired');
    const leaves = projectMt.nodes[NODE].notifiableTopics.map((mt) => mt.twig);
    assert.deepEqual(leaves, ['sht/temperature', 'sht/humidity', 'battery/battery', 'health/wifibars',
      'controlhysteresis/out', 'relay/on']);
  });
});

describe('the simple rule', () => {
  test('round trips through the form\'s shape', () => {
    const s = { topic: T, op: '<', value: 10, hysteresis: 1 };
    assert.deepEqual(notifications.simpleRule(notifications.simpleDefinition(s)), s);
    assert.deepEqual(notifications.simpleDefinition({ ...s, hysteresis: 0 }), { op: '<', args: [{ topic: T }, 10] });
  });

  test('anything else is left to the project\'s Notifications card', () => {
    for (const d of [
      { op: 'and', args: [{ op: '>', args: [{ topic: T }, 1] }] },
      { op: '>=', args: [{ topic: T }, 1] },
      { op: '>', args: [{ topic: T }, { topic: H }] },
      { op: 'stale', topic: T, seconds: 60 },
    ]) assert.equal(notifications.simpleRule(d), null, JSON.stringify(d));
  });
});

describe('on a device\'s back', () => {
  test('its rules, with a mark for one that is true now', () => {
    const { rules } = backOf('control-wired', [rule({ label: 'Too hot', active: true }), rule({ id: 2 })]);
    const rows = [...rules.querySelectorAll('.fi-rule')];
    assert.deepEqual(rows.map((r) => r.querySelector('.fi-rule__name').textContent),
      ['Too hot', 'Temperature (Greenhouse North) > 30']);
    assert.ok(rows[0].classList.contains('fi-rule--active'));
    assert.equal(rows[0].querySelector('.fi-rule__mark').textContent, '●');
    assert.equal(rows[1].querySelector('.fi-rule__mark').textContent, '○');
  });

  test('edited and deleted only by whoever may; a compound rule\'s ✎ is the project\'s editor', () => {
    const { rules } = backOf('control-wired', [
      rule({ id: 1 }),
      rule({ id: 2, may_edit: false }),
      rule({ id: 3, definition: { op: 'and', args: [{ op: '>', args: [{ topic: T }, 1] }, { op: '<', args: [{ topic: H }, 2] }] } }),
    ]);
    const rows = [...rules.querySelectorAll('.fi-rule')];
    assert.deepEqual(rows.map((r) => [!!r.querySelector('.fi-rule__edit'), !!r.querySelector('.fi-rule__delete')]),
      [[true, true], [false, false], [true, true]]);
    let asked = null;
    const listen = (e) => { asked = e.detail.rule; };
    document.addEventListener('frugaliot:ruleedit', listen);
    rows[2].querySelector('.fi-rule__edit').click();
    document.removeEventListener('frugaliot:ruleedit', listen);
    assert.equal(asked && asked.id, 3);
    assert.equal(rules.state.editing, undefined, 'not in this form');
  });

  test('Advanced carries what the form holds to the editor', () => {
    const { rules } = backOf('control-wired');
    const e = rules.state.elements;
    e.op.value = '<';
    e.hysteresis.value = '1';
    e.label.value = 'Cold';
    let asked = null;
    const listen = (ev) => { asked = ev.detail.rule; };
    document.addEventListener('frugaliot:ruleedit', listen);
    [...rules.querySelectorAll('button')].find((b) => b.textContent === 'Advanced').click();
    document.removeEventListener('frugaliot:ruleedit', listen);
    assert.deepEqual(asked, { definition: { op: '<', args: [{ topic: T }, null], hysteresis: 1 }, label: 'Cold', notify_cleared: false });
  });

  test('the list follows the project without losing a half-filled form', () => {
    const { rules, projectMt } = backOf('control-wired');
    rules.state.elements.value.value = '12';
    projectMt.setNotifications([rule()]);
    assert.equal(rules.querySelectorAll('.fi-rule').length, 1);
    assert.equal(rules.state.elements.value.value, '12');
  });

  test('a device with nothing to compare and no rules has no section', () => {
    const { card } = backOf('no-readings');
    assert.equal(card.querySelector('mqtt-noderules'), null);
  });

  test('the form shows the unit, and the reading now as the hint', () => {
    const { rules } = backOf('control-wired');
    const e = rules.state.elements;
    assert.equal(e.topic.value, T);
    assert.equal(e.units.textContent, '°C');
    assert.match(e.value.placeholder, /^\d+(\.\d)?$/);
  });

  test('Add saves the rule, then fetches the project\'s rules again', async () => {
    serve({
      'POST /api/notifications': [201, { ...rule(), delivered: { sent: 1, failed: 0 } }],
      'GET /api/notifications': [200, [rule({ label: 'Cold' })]],
    });
    const { rules, projectMt } = backOf('control-wired');
    const e = rules.state.elements;
    e.op.value = '<';
    e.value.value = '5';
    e.hysteresis.value = '0.5';
    e.label.value = ' Cold ';
    e.cleared.checked = true;
    await rules.save();
    assert.deepEqual(asked[0].body, {
      org: 'dev', project: 'lotus', label: 'Cold', notify_cleared: true,
      definition: { op: '<', args: [{ topic: T }, 5], hysteresis: 0.5 },
    });
    assert.equal(e.message.textContent, 'Saved');
    assert.equal(projectMt.notifications[0].label, 'Cold');
    assert.equal(e.value.value, '', 'the form is cleared for the next one');
  });

  test('a relay is on or off - no number, unit or hysteresis', async () => {
    serve({
      'POST /api/notifications': [201, { ...rule(), delivered: { sent: 1, failed: 0 } }],
      'GET /api/notifications': [200, []],
    });
    const { rules } = backOf('control-wired');
    const e = rules.state.elements;
    e.topic.value = R;
    e.topic.dispatchEvent(new Event('change'));
    assert.deepEqual([...e.op.options].map((o) => o.textContent), ['Is off', 'Is on']);
    assert.ok(e.value.hidden && e.units.hidden && e.hyst.hidden);
    e.op.value = '<';
    await rules.save();
    assert.deepEqual(asked[0].body.definition, { op: '<', args: [{ topic: R }, 0.5] });
    e.topic.value = T;
    e.topic.dispatchEvent(new Event('change'));
    assert.equal(e.value.hidden, false, 'a number again for a reading');
    assert.equal(e.op.options[0].textContent, 'Below');
  });

  test('saved where no browser hears it says so, and why', async () => {
    serve({
      'POST /api/notifications': [201, { ...rule(), delivered: { sent: 0, failed: 0 } }],
      'GET /api/notifications': [200, [rule()]],
    });
    const { rules } = backOf('control-wired');
    rules.state.elements.value.value = '5';
    await rules.save();
    assert.equal(rules.state.elements.message.textContent,
      'Saved - no browser received it. This browser cannot receive notifications');
  });

  test('not a number is refused here, before anything is sent', async () => {
    serve({});
    const { rules } = backOf('control-wired');
    rules.state.elements.value.value = '';
    await rules.save();
    assert.equal(asked.length, 0);
    assert.equal(rules.state.elements.message.textContent, 'Enter a number');
  });

  test('the server\'s refusal is shown', async () => {
    serve({ 'POST /api/notifications': [403, { error: 'You may not read every topic this rule reads' }] });
    const { rules } = backOf('control-wired');
    rules.state.elements.value.value = '5';
    await rules.save();
    assert.equal(rules.state.elements.message.textContent, 'You may not read every topic this rule reads');
  });

  test('editing fills the form, and saving puts the rule back by its id', async () => {
    serve({
      'PUT /api/notifications/7': [200, { ...rule({ id: 7 }), delivered: { sent: 1, failed: 0 } }],
      'GET /api/notifications': [200, []],
    });
    const { rules } = backOf('control-wired', [rule({ id: 7, label: 'Dry', notify_cleared: true,
      definition: { op: '<', args: [{ topic: H }, 20], hysteresis: 2 }, topics: [H] })]);
    rules.querySelector('.fi-rule__edit').click();
    const e = rules.state.elements;
    assert.deepEqual([e.topic.value, e.op.value, e.value.value, e.hysteresis.value, e.label.value, e.cleared.checked],
      [H, '<', '20', '2', 'Dry', true]);
    assert.equal(e.save.textContent, 'Save');
    e.value.value = '25';
    await rules.save();
    assert.equal(asked[0].method, 'PUT');
    assert.deepEqual(asked[0].body.definition, { op: '<', args: [{ topic: H }, 25], hysteresis: 2 });
    assert.equal(e.save.textContent, 'Add', 'back to adding');
  });

  test('delete asks first', async () => {
    serve({ 'DELETE /api/notifications/1': [200, { deleted: true }], 'GET /api/notifications': [200, []] });
    const { rules, projectMt } = backOf('control-wired', [rule({ label: 'Hot' })]);
    let question = null;
    window.confirm = (q) => { question = q; return true; };
    rules.querySelector('.fi-rule__delete').click();
    await settle(); await settle();
    assert.equal(question, 'Delete "Hot"?');
    assert.equal(asked[0].method, 'DELETE');
    assert.deepEqual(projectMt.notifications, []);
  });
});

describe('the project\'s Notifications card', () => {
  function projectRules(rules, browsers = []) {
    serve({ 'GET /api/notifications/push': [200, browsers], 'POST /api/notifications/push/test': [200, { sent: 2, failed: 0 }],
      'POST /api/notifications/push/remove': [200, { removed: true }] });
    const { projectMt } = mock.runScenario('routed-network');
    projectMt.setNotifications(rules);
    const el = document.createElement('mqtt-projectrules');
    el.mt = projectMt;
    document.body.append(el);
    return { el, projectMt };
  }

  test('every rule, the devices it reads as links to their cards, and who hears it', () => {
    const [a, b] = ['esp32-e04075', 'esp32-leaf01'];
    const { el, projectMt } = projectRules([rule({ topics: [`dev/lotus/${a}/sht/temperature`, `dev/lotus/${b}/sht/temperature`],
      subscribers: [{ id: 2, name: 'Asha' }, { id: 3, name: 'Ravi' }] })]);
    const links = [...el.querySelectorAll('.fi-rules__devices .fi-linkbtn')];
    assert.deepEqual(links.map((l) => l.textContent), [projectMt.nodes[a].usableName, projectMt.nodes[b].usableName]);
    assert.deepEqual([...el.querySelectorAll('.fi-rules__person > span')].map((n) => n.textContent), ['Asha', 'Ravi']);
    let opened = null;
    const listen = (e) => { opened = e.detail.nodeId; };
    document.addEventListener('frugaliot:cardopen', listen);
    links[1].click();
    document.removeEventListener('frugaliot:cardopen', listen);
    assert.equal(opened, b);
  });

  test('none yet says where to add one', () => {
    const { el } = projectRules([]);
    assert.ok(el.querySelector('.fi-rules__none'));
  });

  test('this person\'s browsers, each removable, and a test', async () => {
    const { el } = projectRules([], [{ id: 4, user_agent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36', last_ok: null }]);
    await settle(); await settle();
    assert.equal(el.querySelector('.fi-rules__browsers .fi-field__label').textContent, 'Chrome · Android');
    el.querySelector('.fi-rules__browsers button').click();
    await settle();
    assert.deepEqual(asked.find((a) => a.url.endsWith('/push/remove')).body, { id: 4 });
    [...el.querySelectorAll('button')].find((b) => b.textContent === 'Send test').click();
    await settle(); await settle();
    assert.equal(el.state.elements.message.textContent, 'Test sent to 2 browsers');
  });

  test('a browser that cannot receive them says so instead of offering to turn them on', async () => {
    const { el } = projectRules([]);
    await settle();
    assert.equal(el.state.elements.here.textContent, 'This browser cannot receive notifications');
  });
});

describe('the editor\'s rule (N-11)', () => {
  const A = 'dev/lotus/a/sht/temperature';
  const B = 'dev/lotus/b/tank/level';
  const C = 'dev/lotus/b/battery/voltage';
  const cmp = (op, topic, v, more = {}) => ({ op, args: [{ topic }, v], ...more });

  test('nested groups, "for", "no reading" and reading-plus-a-number survive the round trip', () => {
    const def = { op: 'for', seconds: 300, args: [{ op: 'and', args: [
      cmp('>', A, 28, { hysteresis: 1 }),
      { op: 'or', args: [cmp('<', B, 10), cmp('<', C, 3.3), { op: 'stale', topic: C, seconds: 3600 }] },
      cmp('>', A, { op: '+', args: [{ topic: B }, 3] }),
      cmp('<', A, { topic: B }),
    ] }] };
    assert.deepEqual(notifications.ruleDefinition(notifications.ruleModel(def)), def);
  });

  test('a simple rule stays simple, and one the editor cannot show is null', () => {
    const simple = cmp('<', A, 5);
    const m = notifications.ruleModel(simple);
    assert.equal(m.root.kind, 'all');
    assert.deepEqual(notifications.ruleDefinition(m), simple);
    assert.equal(notifications.ruleModel({ op: 'not', args: [simple] }), null);
    assert.equal(notifications.ruleModel(cmp('>', A, { op: '*', args: [{ topic: B }, 2] })), null);
  });

  test('a blank number, or an empty group, is refused with a reason', () => {
    assert.throws(() => notifications.ruleDefinition(notifications.ruleModel(cmp('<', A, null))), /Enter a number/);
    assert.throws(() => notifications.ruleDefinition({ root: { kind: 'all', items: [] }, forMinutes: 0 }), /Add a condition/);
  });
});

describe('the editor on the project\'s card (N-11, N-12, N-14)', () => {
  const [A, B] = ['esp32-e04075', 'esp32-leaf01'];
  function card(rules = [], extra = {}) {
    serve({ 'GET /api/notifications/push': [200, []], 'GET /api/notifications': [200, rules], ...extra });
    const { projectMt } = mock.runScenario('routed-network');
    projectMt.setNotifications(rules);
    const el = document.createElement('mqtt-projectrules');
    el.mt = projectMt;
    document.body.append(el);
    return { el, projectMt, editor: el.querySelector('mqtt-ruleeditor') };
  }
  const change = (node, value) => { node.value = value; node.dispatchEvent(new Event('change')); };
  const button = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);

  test('+ opens an empty one; "Any of" makes a group with the condition inside, and Save posts the tree', async () => {
    const { el, projectMt, editor } = card([], { 'POST /api/notifications': [201, { ...rule(), delivered: { sent: 1 } }] });
    assert.ok(editor.hidden);
    el.querySelector('.fi-rules__head button[title="New notification"]').click();
    assert.equal(editor.hidden, false);
    const rowA = () => editor.querySelectorAll('.fi-cond__row');
    change(rowA()[0].querySelector('.fi-cond__kind'), `node:${A}`);
    const tA = editor.querySelector('.fi-cond__reading').value;
    change(rowA()[0].querySelector('.fi-ruleform__value'), '28');
    button(editor, 'Add condition').click();
    change(rowA()[1].querySelector('.fi-cond__kind'), 'any');      // the second becomes a group, with itself inside
    change(rowA()[2].querySelector('.fi-cond__kind'), `node:${B}`);
    const tB = rowA()[2].querySelector('.fi-cond__reading').value;
    change(rowA()[2].querySelector('.fi-ruleform__op'), '<');
    change(rowA()[2].querySelector('.fi-ruleform__value'), '10');
    button(editor.querySelector('.fi-cond__group--nested'), 'Add condition').click();
    change(rowA()[3].querySelector('.fi-cond__kind'), 'stale');
    assert.equal(editor.querySelectorAll('.fi-cond__group--nested .fi-cond').length, 2);
    editor.state.elements.label.value = 'Hot and low';
    editor.state.elements.icon.value = '🔥';
    await editor.save();
    const sent = asked.find((a) => a.method === 'POST').body;
    assert.deepEqual(sent.definition, { op: 'and', args: [
      { op: '>', args: [{ topic: tA }, 28] },
      { op: 'or', args: [{ op: '<', args: [{ topic: tB }, 10] }, { op: 'stale', topic: tB, seconds: 3600 }] },
    ] });
    assert.deepEqual([sent.org, sent.project, sent.label, sent.icon, sent.cooldown_s, sent.enabled], ['dev', 'lotus', 'Hot and low', '🔥', 3600, true]);
    assert.ok(editor.hidden, 'closed once saved');
    assert.ok(projectMt);
  });

  test('a relay is on or off; choosing a number reading instead asks for a number', async () => {
    serve({ 'GET /api/notifications/push': [200, []], 'GET /api/notifications': [200, []],
      'POST /api/notifications': [201, { ...rule(), delivered: { sent: 1 } }] });
    const { projectMt } = mock.runScenario('control-wired');
    const el = document.createElement('mqtt-projectrules');
    el.mt = projectMt;
    document.body.append(el);
    const editor = el.querySelector('mqtt-ruleeditor');
    editor.load({ definition: { op: '<', args: [{ topic: R }, 0.5] } });
    const row = () => editor.querySelector('.fi-cond__row');
    assert.equal(row().querySelector('.fi-ruleform__op').value, '<');
    assert.deepEqual([...row().querySelector('.fi-ruleform__op').options].map((o) => o.textContent), ['Is on', 'Is off']);
    assert.equal(row().querySelector('.fi-ruleform__value'), null);
    change(row().querySelector('.fi-cond__reading'), T);
    assert.equal(row().querySelector('.fi-ruleform__value').value, '', 'not the 0.5 on/off was compared with');
    change(row().querySelector('.fi-cond__reading'), R);
    change(row().querySelector('.fi-ruleform__op'), '>');
    await editor.save();
    assert.deepEqual(asked.find((a) => a.method === 'POST').body.definition, { op: '>', args: [{ topic: R }, 0.5] });
  });

  test('a rule from a device\'s back opens the project, its Notifications card, and the rule', () => {
    serve({ 'GET /api/notifications/push': [200, []] });
    const p = document.createElement('mqtt-dashboard');
    document.body.append(p);
    const { projectMt } = mock.runScenario('routed-network');
    document.dispatchEvent(new CustomEvent('frugaliot:projectchanged', { detail: { projectMt, organization: 'dev', project: 'lotus' } }));
    const T1 = `dev/lotus/${A}/sht/temperature`;
    document.dispatchEvent(new CustomEvent('frugaliot:ruleedit', { detail: { rule: rule({ id: 9, label: 'Warm',
      definition: { op: 'or', args: [{ op: '>', args: [{ topic: T1 }, 30] }, { op: '>', args: [{ topic: T1 }, { topic: `dev/lotus/${B}/sht/temperature` }] }] } }) } }));
    const editor = p.querySelector('mqtt-projectback mqtt-ruleeditor');
    assert.ok(editor && !editor.hidden, 'the editor is open on the back');
    assert.equal(editor.querySelector('.fi-cond__join').value, 'any');
    assert.equal(editor.querySelectorAll('.fi-cond').length, 2);
    assert.equal(editor.state.elements.label.value, 'Warm');
    assert.equal(editor.state.elements.save.textContent, 'Save');
  });

  test('anyone can send a rule to themselves, or stop', async () => {
    const { el } = card([rule({ id: 4, subscribed: false }), rule({ id: 5, subscribed: true })], {
      'POST /api/notifications/4/subscribers': [200, {}], 'DELETE /api/notifications/5/subscribers/me': [200, {}] });
    const [a, b] = [...el.querySelectorAll('.fi-rules__me')];
    assert.deepEqual([a.textContent, b.textContent], ['Send to me', 'Stop sending to me']);
    a.click(); await settle();
    b.click(); await settle();
    assert.deepEqual(asked.filter((x) => x.method !== 'GET').map((x) => [x.method, x.url]),
      [['POST', '/api/notifications/4/subscribers'], ['DELETE', '/api/notifications/5/subscribers/me']]);
  });

  test('an administrator removes and adds people', async () => {
    const { el } = card([rule({ id: 4, subscribers: [{ id: 2, name: 'Asha' }] })], {
      'DELETE /api/notifications/4/subscribers/2': [200, {}],
      'GET /api/notifications/4/people': [200, [{ id: 3, name: 'Ravi' }]],
      'POST /api/notifications/4/subscribers': [200, {}] });
    el.querySelector('.fi-rules__person button').click();
    await settle();
    button(el, 'Add person').click();
    await settle(); await settle();
    change(el.querySelector('.fi-rules__people'), '3');
    await settle();
    const writes = asked.filter((x) => x.method !== 'GET');
    assert.deepEqual(writes.map((x) => [x.method, x.url, x.body]), [
      ['DELETE', '/api/notifications/4/subscribers/2', undefined], ['POST', '/api/notifications/4/subscribers', { user_id: 3 }]]);
  });

  test('⟳ asks the server again - nothing else polls it', async () => {
    const { el, projectMt } = card([], {});
    answers['GET /api/notifications'] = [200, [rule({ label: 'New' })]];
    el.querySelector('.fi-rules__head button[title="Refresh"]').click();
    await settle(); await settle();
    assert.equal(projectMt.notifications[0].label, 'New');
  });
});

describe('the 🔔 on a card (N-13)', () => {
  test('shows while one of its rules is true, named in its title, and turns the card over', () => {
    const { projectMt } = mock.runScenario('control-wired');
    const card = document.createElement('mqtt-devicecard');
    card.mt = projectMt.nodes[NODE];
    card.setAttribute('mode', 'summary');
    document.body.append(card);
    assert.equal(card.querySelector('.fi-bell'), null);
    projectMt.setNotifications([rule({ active: true, label: 'Hot' }), rule({ id: 2, active: true, enabled: false })]);
    const bell = card.querySelector('.fi-bell');
    assert.equal(bell.getAttribute('title'), 'Hot');
    bell.click();
    assert.equal(card.getAttribute('mode'), 'back');
  });
});

describe('browser names', () => {
  test('enough to tell a phone from a laptop', () => {
    assert.equal(notifications.browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Version/17.0 Mobile Safari/604.1'), 'Safari · iOS');
    assert.equal(notifications.browserName('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36 Edg/120.0'), 'Edge · Windows');
    assert.equal(notifications.browserName('Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:121.0) Gecko Firefox/121.0'), 'Firefox · macOS');
  });
});

describe('opening a card from elsewhere (N-8b)', () => {
  function page(scenario) {
    const p = document.createElement('mqtt-dashboard');
    document.body.append(p);
    const { projectMt } = mock.runScenario(scenario);
    document.dispatchEvent(new CustomEvent('frugaliot:projectchanged', { detail: { projectMt, organization: 'dev', project: 'lotus' } }));
    return { p, projectMt };
  }
  const cardOf = (p, nodeId) => [...p.querySelectorAll('mqtt-devicecard')].find((c) => c.mt.nodeId === nodeId);

  test('a notification\'s link, ?card=, opens that card', () => {
    window.history.replaceState(null, '', '/dashboard/?organization=dev&project=lotus&card=esp32-leaf01');
    try {
      const { p } = page('routed-network');
      assert.equal(cardOf(p, 'esp32-office').getAttribute('mode'), 'summary', 'a project this size starts as summaries');
      assert.equal(cardOf(p, 'esp32-leaf01').getAttribute('mode'), 'front');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  test('a notification clicked with the project open opens its card in place', () => {
    const { p, projectMt } = page('routed-network');
    p.querySelector('.fi-header__gear .fi-btn').click();
    notifications.openFromNotification('/dashboard/?organization=dev&project=lotus&card=esp32-leaf01', projectMt);
    assert.equal(p.querySelector('mqtt-projectback'), null, 'still on the back');
    assert.equal(cardOf(p, 'esp32-leaf01').getAttribute('mode'), 'front');
  });

  test('a device tapped in the Network card turns the project over and opens its card', () => {
    const { p } = page('routed-network');
    p.querySelector('.fi-header__gear .fi-btn').click();
    const back = p.querySelector('mqtt-projectback');
    back.toggle('network');
    const box = back.querySelector('[data-node="esp32-leaf01"]');
    assert.ok(box, 'no box for the device');
    box.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assert.equal(p.querySelector('mqtt-projectback'), null, 'still on the back');
    assert.equal(cardOf(p, 'esp32-leaf01').getAttribute('mode'), 'front');
  });

  test('the Network card is built once, however often it is opened', () => {
    const { p } = page('routed-network');
    p.querySelector('.fi-header__gear .fi-btn').click();
    const back = p.querySelector('mqtt-projectback');
    back.toggle('network'); back.toggle('network'); back.toggle('network');
    assert.equal(back.querySelectorAll('.fi-networkcard').length, 1);
  });
});
