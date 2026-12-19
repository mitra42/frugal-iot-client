/*
 * Frugal IoT client - notifications: the rules on a device's back (mqtt-noderules), the
 * Notifications card on a project's back (mqtt-projectrules), and push in this browser.
 *
 * The server stores the rules and the logger evaluates them; this only edits them, through
 * /api/notifications. Section numbers (N-n) are frugal-iot-server/docs/NOTIFICATIONS_PLAN.md's.
 * Light DOM, like the cards they sit in.
 */
import { HTMLElementExtendedMinimum } from '/node_modules/html-element-extended/htmlelementextended.js';
import { el, getString, getStringWith, language, nowMs, relativeTime, unitSuffix } from './core.js';

const API = '/api/notifications';

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error((json && (json.message || json.error)) || `${API}${path} ${res.status}`);
  return json;
}

// ===== the rule the card's form edits =====

// A reading of one device above or below a number - the shape of controlhysteresis (N-6). Anything
// else was made elsewhere, and the form leaves it alone. null if it is not this shape.
function simpleRule(definition) {
  const d = definition || {};
  if (!['<', '>'].includes(d.op) || !Array.isArray(d.args) || (d.args.length !== 2)) return null;
  if (Object.keys(d).some((k) => !['op', 'args', 'hysteresis'].includes(k))) return null;
  const [a, b] = d.args;
  if (!a || (typeof a.topic !== 'string') || (Object.keys(a).length !== 1) || (typeof b !== 'number')) return null;
  return { topic: a.topic, op: d.op, value: b, hysteresis: d.hysteresis || 0 };
}
function simpleDefinition({ topic, op, value, hysteresis }) {
  const d = { op, args: [{ topic }, value] };
  if (hysteresis > 0) d.hysteresis = hysteresis;
  return d;
}

// An on/off reading is 1 or 0, so on is above this and off below - see ON_OFF in frugal-iot-server/lib/notifications.js
const ON_OFF = 0.5;
const isOnOff = (mt) => !!mt && (mt.type === 'bool');

// ===== the rule the project's editor edits (N-11) =====

// One the server also accepts - see ICONS in frugal-iot-server/lib/notifications.js
const ICONS = ['🌡️', '💧', '🌱', '🔥', '❄️', '☀️', '🔋', '📶', '🚰', '⚠️', '🔔'];

// A definition as the editor holds it: groups of conditions, each a reading compared with a number
// or with another reading plus a number, or "no reading for". Anything else - not, other
// arithmetic - gives null, and the rule can only be deleted.
//   group   { kind: 'all' | 'any', items: [...] }
//   compare { kind: 'compare', topic, op, rhs: { value } | { topic, offset }, hysteresis }
//   stale   { kind: 'stale', topic, minutes }
function conditionModel(d) {
  if (!d || (typeof d !== 'object')) return null;
  if ((d.op === 'and') || (d.op === 'or')) {
    const items = (d.args || []).map(conditionModel);
    return items.includes(null) ? null : { kind: (d.op === 'and') ? 'all' : 'any', items };
  }
  if (d.op === 'stale') return (typeof d.topic === 'string') ? { kind: 'stale', topic: d.topic, minutes: d.seconds / 60 } : null;
  if (!['<', '>'].includes(d.op) || !Array.isArray(d.args) || (d.args.length !== 2)) return null;
  const [a, b] = d.args;
  if (!a || (typeof a.topic !== 'string') || (Object.keys(a).length !== 1)) return null;
  let rhs = null;
  if ((typeof b === 'number') || (b === null)) rhs = { value: b };
  else if (b && (typeof b.topic === 'string') && (Object.keys(b).length === 1)) rhs = { topic: b.topic, offset: 0 };
  else if (b && ['+', '-'].includes(b.op) && Array.isArray(b.args) && b.args[0] && (typeof b.args[0].topic === 'string')
    && (typeof b.args[1] === 'number')) rhs = { topic: b.args[0].topic, offset: (b.op === '-') ? -b.args[1] : b.args[1] };
  return rhs && { kind: 'compare', topic: a.topic, op: d.op, rhs, hysteresis: d.hysteresis || 0 };
}
function ruleModel(definition) {
  let d = definition;
  let forMinutes = 0;
  if (d && (d.op === 'for') && Array.isArray(d.args)) { forMinutes = d.seconds / 60; d = d.args[0]; }
  const c = conditionModel(d);
  if (!c) return null;
  return { root: ['all', 'any'].includes(c.kind) ? c : { kind: 'all', items: [c] }, forMinutes };
}

// Throws an Error to show the person when something is missing
function conditionDefinition(c) {
  const number = (v, min = -Infinity) => {
    if ((v === '') || (v === null) || (v === undefined) || !Number.isFinite(Number(v)) || (Number(v) < min)) {
      throw new Error(getString('Enter a number'));
    }
    return Number(v);
  };
  if ((c.kind === 'all') || (c.kind === 'any')) {
    if (!c.items.length) throw new Error(getString('Add a condition'));
    // A group of one is just that one - which keeps a device's simple rule simple
    if (c.items.length === 1) return conditionDefinition(c.items[0]);
    return { op: (c.kind === 'all') ? 'and' : 'or', args: c.items.map(conditionDefinition) };
  }
  if (c.kind === 'stale') return { op: 'stale', topic: c.topic, seconds: Math.round(number(c.minutes, 1) * 60) };
  const rhs = (c.rhs.topic === undefined) ? number(c.rhs.value)
    : (Number(c.rhs.offset || 0) ? { op: '+', args: [{ topic: c.rhs.topic }, number(c.rhs.offset)] } : { topic: c.rhs.topic });
  const d = { op: c.op, args: [{ topic: c.topic }, rhs] };
  const h = (c.hysteresis === '') ? 0 : number(c.hysteresis || 0, 0);
  if (h > 0) d.hysteresis = h;
  return d;
}
function ruleDefinition({ root, forMinutes }) {
  const d = conditionDefinition(root);
  const m = Number(forMinutes || 0);
  if (!Number.isFinite(m) || (m < 0)) throw new Error(getString('Enter a number'));
  return m ? { op: 'for', args: [d], seconds: Math.round(m * 60) } : d;
}

// ===== push in this browser (N-6b) =====

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
  || ((navigator.platform === 'MacIntel') && (navigator.maxTouchPoints > 1));
const isInstalled = () => !!((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
  || navigator.standalone);

// 'ready', 'install' (iOS offers push only to a page on the Home Screen), 'blocked' or 'unsupported'
function pushAvailability() {
  if ((typeof navigator === 'undefined') || !('serviceWorker' in navigator)
    || (typeof window.PushManager === 'undefined') || (typeof window.Notification === 'undefined')) {
    return (typeof navigator !== 'undefined' && isIos() && !isInstalled()) ? 'install' : 'unsupported';
  }
  return (Notification.permission === 'denied') ? 'blocked' : 'ready';
}
const AVAILABILITY_TEXT = {
  install: 'Add to Home Screen first',
  blocked: 'Notifications are blocked in this browser',
  unsupported: 'This browser cannot receive notifications',
};

function keyBytes(base64url) {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
const sameKey = (buffer, bytes) => !!buffer && (new Uint8Array(buffer).join() === bytes.join());

// Looking must not register a worker, so this finds one only if the page already has it
async function currentSubscription() {
  if ((pushAvailability() !== 'ready') || (Notification.permission !== 'granted')) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

// Pass the promise of Notification.requestPermission(), made in the click handler before anything
// is awaited: a browser asks only in direct answer to a click.
async function enablePush(permission = Notification.requestPermission()) {
  if ((await permission) !== 'granted') throw new Error(getString(AVAILABILITY_TEXT.blocked));
  const { publicKey } = await api('GET', '/vapid');
  const key = keyBytes(publicKey);
  await navigator.serviceWorker.register('/service-worker.js');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // Made with a key the server no longer has - its pushes would all be refused
  if (sub && !sameKey(sub.options && sub.options.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('POST', '/push', { subscription: sub.toJSON(), language });
  return sub;
}
async function disablePush() {
  const sub = await currentSubscription();
  if (!sub) return;
  await api('POST', '/push/remove', { endpoint: sub.endpoint });
  await sub.unsubscribe();
}

// "Chrome · Android" from a user agent - enough to tell someone's phone from their laptop
function browserName(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : '';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return [b, os].filter(Boolean).join(' · ') || ua.slice(0, 40) || '?';
}

// A notification was clicked with this page open: the same project opens the card in place, any
// other is a fresh load of the link
function openFromNotification(url, projectMt = document.querySelector('mqtt-wrapper')?.projectMt) {
  const to = new URL(url, location.href);
  const nodeId = to.searchParams.get('card');
  if (projectMt && nodeId && (projectMt.organization === to.searchParams.get('organization'))
    && (projectMt.project === to.searchParams.get('project'))) {
    document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId } }));
  } else {
    location.assign(to.href);
  }
}

if ((typeof navigator !== 'undefined') && navigator.serviceWorker) {
  // A notification arrived: the rule's state has changed, so the cards' marks have too (N-6a)
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && (e.data.type === 'frugaliot:notification')) {
      const projectMt = document.querySelector('mqtt-wrapper')?.projectMt;
      if (projectMt) projectMt.fetchNotifications();
    } else if (e.data && (e.data.type === 'frugaliot:open')) {
      openFromNotification(e.data.url);
    }
  });
  // Re-sent each visit: the server keeps the language this page is in, and whose browser it is now
  currentSubscription()
    .then((sub) => sub && api('POST', '/push', { subscription: sub.toJSON(), language }))
    .catch(() => {});
}

// ===== shared =====

const ruleName = (r) => r.label || r.text || '';

function ruleRow(r, buttons = []) {
  return el('div', { class: `fi-rule${r.active ? ' fi-rule--active' : ''}${r.enabled === false ? ' fi-rule--disabled' : ''}` }, [
    el('span', { class: 'fi-rule__mark', textContent: r.active ? '●' : '○', title: r.active ? 'True now' : 'Not true now' }),
    r.icon ? el('span', { class: 'fi-rule__icon', i8n: false, textContent: r.icon }) : null,
    el('span', { class: 'fi-rule__name', i8n: false, textContent: ruleName(r) }),
    r.last_fired ? el('span', { class: 'fi-rule__last', i8n: false, title: getString('Last notified'),
      textContent: relativeTime(nowMs() - r.last_fired) }) : null,
    ...buttons,
  ].filter(Boolean));
}

function deleteButton(r, projectMt, onError) {
  if (!r.may_edit) return null;
  return el('button', {
    class: 'fi-btn fi-rule__delete', type: 'button', title: 'Delete', textContent: '🗑',
    onclick: async (e) => {
      e.stopPropagation();
      if (!window.confirm(getStringWith('Delete "%s"?', ruleName(r)))) return;
      try { await api('DELETE', `/${r.id}`); } catch (err) { onError(err.message); }
      projectMt.fetchNotifications();
    },
  });
}

// Listens for the project's rules changing, and redraws only its list - never a half-filled form
class RulesElement extends HTMLElementExtendedMinimum {
  constructor() {
    super();
    this.state.elements = {};
    this.onChanged = this.onChanged.bind(this);
  }
  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('frugaliot:notificationschanged', this.onChanged);
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:notificationschanged', this.onChanged);
  }
  onChanged(e) {
    if (e.detail && (e.detail.projectMt === this.projectMt)) this.refreshList();
  }
  say(text, isError = false) {
    const m = this.state.elements.message;
    if (!m) return;
    m.textContent = text;
    m.classList.toggle('fi-rules__message--error', isError);
  }
  // Push first, so the server's confirmation reaches this browser too - which is what tells someone
  // notifications work here (N-5). `permission` was asked for in the click, before any await.
  async persist(id, body, permission) {
    let pushProblem = null;
    if ((pushAvailability() === 'ready') && (permission || (Notification.permission === 'granted'))) {
      try { await enablePush(permission || Promise.resolve(Notification.permission)); } catch (err) { pushProblem = err.message; }
    }
    try {
      const saved = id ? await api('PUT', `/${id}`, body) : await api('POST', '', body);
      const reached = saved.delivered && saved.delivered.sent;
      const why = pushProblem || getString(AVAILABILITY_TEXT[pushAvailability()] || '');
      this.say(reached ? getString('Saved') : [getString('Saved - no browser received it'), why].filter(Boolean).join('. '), !reached);
      await this.projectMt.fetchNotifications();
      return true;
    } catch (err) {
      this.say(err.message, true);
      return false;
    }
  }
}
// Before any await - see enablePush
const askPermission = () => (((pushAvailability() === 'ready') && (Notification.permission === 'default'))
  ? Notification.requestPermission() : null);
// To the project's Notifications card, where every rule can be edited (N-11)
const editElsewhere = (rule) => document.dispatchEvent(new CustomEvent('frugaliot:ruleedit', { detail: { rule } }));

// ===== a device's back =====

class MqttNodeRules extends RulesElement {
  get nodeMt() { return this.mt; }
  get projectMt() { return this.mt && this.mt.projectMt; }

  render0() {
    if (!this.nodeMt) return null;
    const e = this.state.elements;
    return [
      e.list = el('div', { class: 'fi-rules__list' }, this.listContent()),
      this.nodeMt.notifiableTopics.length ? this.renderForm() : null,
      e.message = el('div', { class: 'fi-rules__message', i8n: false, 'aria-live': 'polite' }),
    ];
  }
  refreshList() {
    if (this.state.elements.list) this.state.elements.list.replaceChildren(...this.listContent());
  }
  listContent() {
    return this.nodeMt.notifications.map((r) => ruleRow(r, [
      (r.may_edit && ruleModel(r.definition)) ? el('button', {
        class: 'fi-btn fi-rule__edit', type: 'button', title: 'Edit', textContent: '✎',
        // Only a reading of this device against a number fits this form; the rest open the editor
        onclick: (ev) => { ev.stopPropagation(); if (this.fitsForm(r)) this.edit(r); else editElsewhere(r); },
      }) : null,
      deleteButton(r, this.projectMt, (m) => this.say(m, true)),
    ].filter(Boolean)));
  }

  fitsForm(r) {
    const s = simpleRule(r.definition);
    return !!s && !!this.topicMt(s.topic) && !r.icon && (r.cooldown_s === undefined || r.cooldown_s === 3600)
      && (r.enabled !== false);
  }

  // [reading] [below|above] [value] unit ± [hysteresis] - the control's compact form (CARDS_UX.md D-19) -
  // then a label. Not folded away: only a card's Advanced is (CARDS_UX.md 3.3); Advanced here is
  // the project's editor, for anything more (N-11).
  renderForm() {
    const e = this.state.elements;
    const topics = this.nodeMt.notifiableTopics;
    return e.form = el('form', {
      class: 'fi-ruleform',
      onsubmit: (ev) => { ev.preventDefault(); this.save(); },
    }, [
      el('label', { class: 'fi-ruleform__lead', textContent: 'Notify me when' }),
      el('div', { class: 'fi-ruleform__when' }, [
        e.topic = el('select', { class: 'fi-ruleform__topic', onchange: () => this.showUnits() },
          topics.map((mt) => el('option', { value: mt.topicPath, i8n: false,
            textContent: `${getString(mt.groupName)}: ${getString(mt.name)}` }))),
        e.op = el('select', { class: 'fi-ruleform__op' }, [
          el('option', { value: '<', textContent: 'Below' }),
          el('option', { value: '>', textContent: 'Above' }),
        ]),
        e.value = el('input', { class: 'fi-ruleform__value', type: 'number', step: 'any', required: true, inputmode: 'decimal' }),
        e.units = el('span', { class: 'fi-ruleform__units', i8n: false }),
        // The ± and its value are one item, so a wrap cannot strand the symbol
        e.hyst = el('span', { class: 'fi-when__hyst', title: 'Hysteresis' }, [
          el('span', { class: 'fi-when__pm', i8n: false, textContent: '±' }),
          e.hysteresis = el('input', { class: 'fi-ruleform__hyst', type: 'number', step: 'any', min: '0',
            inputmode: 'decimal', title: 'Hysteresis' }),
        ]),
      ]),
      e.label = el('input', { class: 'fi-ruleform__label', type: 'text', maxlength: '100',
        placeholder: 'Label', title: 'Shown in the notification' }),
      el('label', { class: 'fi-ruleform__cleared' }, [
        e.cleared = el('input', { type: 'checkbox' }),
        el('span', { textContent: 'Also when it clears' }),
      ]),
      el('div', { class: 'fi-ruleform__buttons' }, [
        e.save = el('button', { class: 'fi-btn', type: 'submit', textContent: 'Add' }),
        e.cancel = el('button', { class: 'fi-btn', type: 'button', textContent: 'Cancel', hidden: true,
          onclick: () => this.reset() }),
        el('button', { class: 'fi-btn', type: 'button', textContent: 'Advanced', onclick: () => this.advanced() }),
      ]),
      // A div is not one of the tags el() translates
      el('div', { class: 'fi-ruleform__note', i8n: false,
        textContent: AVAILABILITY_TEXT[pushAvailability()] ? getString(AVAILABILITY_TEXT[pushAvailability()]) : '' }),
    ]);
  }
  topicMt(topicPath) {
    return this.nodeMt.notifiableTopics.find((mt) => mt.topicPath === topicPath);
  }
  // The unit, and the reading now as a hint to what a sensible limit is; on/off has neither, only "is on"
  showUnits() {
    const e = this.state.elements;
    const mt = this.topicMt(e.topic.value);
    const onOff = isOnOff(mt);
    e.op.options[0].textContent = getString(onOff ? 'Is off' : 'Below');
    e.op.options[1].textContent = getString(onOff ? 'Is on' : 'Above');
    for (const x of [e.value, e.units, e.hyst]) x.hidden = onOff;
    e.value.required = !onOff;
    if (!mt) return;
    e.units.textContent = unitSuffix(mt.units).trim();
    e.value.placeholder = (typeof mt.state.value === 'number') ? mt.state.value.toFixed(mt.decimals) : '';
  }
  connectedCallback() {
    super.connectedCallback();
    if (this.state.elements.topic) this.showUnits();
  }

  edit(r) {
    const s = simpleRule(r.definition);
    const e = this.state.elements;
    if (!s || !e.form) return;
    this.state.editing = r.id;
    // A rule on a reading this device has stopped reporting keeps its topic as an option
    if (!this.topicMt(s.topic)) e.topic.append(el('option', { value: s.topic, i8n: false, textContent: s.topic }));
    e.topic.value = s.topic;
    e.op.value = s.op;
    e.value.value = String(s.value);
    e.hysteresis.value = s.hysteresis ? String(s.hysteresis) : '';
    e.label.value = r.label || '';
    e.cleared.checked = !!r.notify_cleared;
    e.save.textContent = getString('Save');
    e.cancel.hidden = false;
    this.showUnits();
    if (e.form.scrollIntoView) e.form.scrollIntoView({ block: 'nearest' }); // jsdom has none
    e.value.focus();
  }
  // What the form holds so far, carried to the editor - a blank value stays blank there
  advanced() {
    const e = this.state.elements;
    const onOff = isOnOff(this.topicMt(e.topic.value));
    const value = onOff ? ON_OFF : (e.value.value === '') ? null : Number(e.value.value);
    const hysteresis = onOff ? 0 : Number(e.hysteresis.value || 0);
    const editing = this.state.editing && this.nodeMt.notifications.find((r) => r.id === this.state.editing);
    editElsewhere({
      ...(editing || {}),
      definition: { op: e.op.value, args: [{ topic: e.topic.value }, value], ...(hysteresis > 0 ? { hysteresis } : {}) },
      label: e.label.value.trim(), notify_cleared: e.cleared.checked,
    });
    this.reset();
  }
  reset() {
    const e = this.state.elements;
    this.state.editing = null;
    e.form.reset();
    e.save.textContent = getString('Add');
    e.cancel.hidden = true;
    this.showUnits();
  }

  async save() {
    const e = this.state.elements;
    const permission = askPermission();
    const onOff = isOnOff(this.topicMt(e.topic.value));
    const value = onOff ? ON_OFF : Number(e.value.value);
    const hysteresis = (onOff || (e.hysteresis.value === '')) ? 0 : Number(e.hysteresis.value);
    if ((!onOff && (e.value.value === '')) || !Number.isFinite(value) || !Number.isFinite(hysteresis) || (hysteresis < 0)) {
      this.say(getString('Enter a number'), true);
      return;
    }
    const nodeMt = this.nodeMt;
    const body = {
      org: nodeMt.organization, project: nodeMt.project,
      definition: simpleDefinition({ topic: e.topic.value, op: e.op.value, value, hysteresis }),
      label: e.label.value.trim(), notify_cleared: e.cleared.checked,
    };
    e.save.disabled = true;
    if (await this.persist(this.state.editing, body, permission)) this.reset();
    e.save.disabled = false;
  }
}
customElements.define('mqtt-noderules', MqttNodeRules);

// ===== the editor, on the project's Notifications card (N-11) =====

// Built from its model and redrawn whole when the shape changes - a condition added, a device
// picked - so the model is all the state there is. Numbers are read on change, which a click on
// Save follows, since leaving the field fires it first.
class MqttRuleEditor extends HTMLElementExtendedMinimum {
  constructor() {
    super();
    this.state.elements = {};
  }
  get projectMt() { return this.mt; }

  // A rule from the list, or what a device's form held - its id, if any, is the one saved over
  load(rule = {}) {
    const model = rule.definition ? ruleModel(rule.definition) : null;
    this.state.id = rule.id || null;
    this.state.model = model || { root: { kind: 'all', items: [this.newCompare()] }, forMinutes: 0 };
    this.state.rule = {
      label: rule.label || '', icon: rule.icon || '', notify_cleared: !!rule.notify_cleared,
      cooldown_s: (rule.cooldown_s === undefined) ? 3600 : rule.cooldown_s, enabled: rule.enabled !== false,
    };
    this.renderAndReplace();
  }

  get devices() {
    return Object.values(this.projectMt.nodes).filter((n) => n.notifiableTopics.length);
  }
  nodeIdOf(topic) { return (topic || '').split('/')[2]; }
  topicsOf(nodeId) {
    const nodeMt = this.projectMt.nodes[nodeId];
    return nodeMt ? nodeMt.notifiableTopics : [];
  }
  newCompare(nodeId = this.devices[0] && this.devices[0].nodeId) {
    const t = this.topicsOf(nodeId)[0];
    const c = { kind: 'compare', topic: '', op: '>', rhs: { value: null }, hysteresis: 0 };
    if (t) this.setTopic(c, t.topicPath);
    return c;
  }
  isOnOff(topic) { return isOnOff(topic && this.projectMt.findTopic ? this.projectMt.findTopic(topic) : null); }
  // An on/off reading is compared with ON_OFF and nothing else; leaving one drops that number too
  setTopic(c, topic) {
    const was = this.isOnOff(c.topic);
    c.topic = topic;
    if (this.isOnOff(topic)) { c.rhs = { value: ON_OFF }; c.hysteresis = 0; } else if (was) c.rhs = { value: null };
  }

  render() {
    if (!this.projectMt || !this.state.model) return null;
    const e = this.state.elements;
    const r = this.state.rule;
    const minutes = (s) => String(Math.round(s / 6) / 10);
    return el('form', { class: 'fi-ruleedit', onsubmit: (ev) => { ev.preventDefault(); this.save(); } }, [
      el('div', { class: 'fi-ruleedit__when' }, [
        el('label', { class: 'fi-ruleform__lead', textContent: 'Notify me when' }),
        this.renderGroupBody(this.state.model.root, null),
      ]),
      el('label', { class: 'fi-ruleedit__line' }, [
        el('span', { textContent: 'For at least' }),
        e.forMinutes = el('input', { class: 'fi-ruleform__value', type: 'number', step: 'any', min: '0', inputmode: 'decimal',
          value: this.state.model.forMinutes ? String(this.state.model.forMinutes) : '' }),
        el('span', { textContent: 'min' }),
      ]),
      el('div', { class: 'fi-ruleedit__line' }, [
        e.icon = el('select', { class: 'fi-ruleedit__icon', title: 'Icon' }, [
          el('option', { value: '', textContent: '-', i8n: false }),
          ...ICONS.map((i) => el('option', { value: i, textContent: i, i8n: false })),
        ]),
        e.label = el('input', { class: 'fi-ruleform__label', type: 'text', maxlength: '100',
          placeholder: 'Label', title: 'Shown in the notification', value: r.label }),
      ]),
      el('label', { class: 'fi-ruleform__cleared' }, [
        e.cleared = el('input', { type: 'checkbox' }),
        el('span', { textContent: 'Also when it clears' }),
      ]),
      el('label', { class: 'fi-ruleedit__line' }, [
        el('span', { textContent: 'Not again within' }),
        e.cooldown = el('input', { class: 'fi-ruleform__value', type: 'number', step: 'any', min: '0', inputmode: 'decimal',
          value: minutes(r.cooldown_s) }),
        el('span', { textContent: 'min' }),
      ]),
      el('label', { class: 'fi-ruleform__cleared' }, [
        e.enabled = el('input', { type: 'checkbox' }),
        el('span', { textContent: 'On' }),
      ]),
      el('div', { class: 'fi-ruleform__buttons' }, [
        e.save = el('button', { class: 'fi-btn', type: 'submit', textContent: this.state.id ? 'Save' : 'Add' }),
        el('button', { class: 'fi-btn', type: 'button', textContent: 'Cancel',
          onclick: () => this.dispatchEvent(new CustomEvent('frugaliot:ruleeditdone', { bubbles: true })) }),
      ]),
    ]);
  }
  // el() sets attributes, and an attribute is not what a select shows or a box is ticked by
  renderAndReplace() {
    super.renderAndReplace();
    const e = this.state.elements;
    const r = this.state.rule;
    if (e.icon) {
      e.icon.value = r.icon;
      e.cleared.checked = r.notify_cleared;
      e.enabled.checked = r.enabled;
    }
    this.querySelectorAll('select[data-value]').forEach((sel) => { sel.value = sel.getAttribute('data-value'); });
  }
  // What the fields hold now, into the model, so a redraw keeps them
  keepFields() {
    const e = this.state.elements;
    if (!e.label) return;
    Object.assign(this.state.rule, {
      label: e.label.value, icon: e.icon.value, notify_cleared: e.cleared.checked, enabled: e.enabled.checked,
      cooldown_s: (e.cooldown.value === '') ? 0 : Math.round(Number(e.cooldown.value) * 60),
    });
    this.state.model.forMinutes = e.forMinutes.value;
  }
  redraw() {
    this.keepFields();
    this.renderAndReplace();
  }

  // A group's own all/any is its row's first select (or, at the top, beside "Notify me when")
  renderGroupBody(group, parent) {
    return el('div', { class: `fi-cond__group${parent ? ' fi-cond__group--nested' : ''}` }, [
      parent ? null : this.select('fi-cond__join', group.kind, [['all', 'All of'], ['any', 'Any of']],
        (v) => { group.kind = v; this.redraw(); }),
      ...group.items.map((c) => this.renderCondition(c, group)),
      el('button', { class: 'fi-btn fi-cond__add', type: 'button', textContent: 'Add condition',
        onclick: () => {
          const last = [...group.items].reverse().find((c) => c.topic);
          group.items.push(this.newCompare(last ? this.nodeIdOf(last.topic) : undefined));
          this.redraw();
        } }),
    ].filter(Boolean));
  }

  // Its first select says what it is: a device (a comparison on one of its readings), "No reading
  // from", or "All of"/"Any of", which makes it a group - with this condition inside, if it was one
  renderCondition(c, group) {
    const remove = el('button', { class: 'fi-btn fi-cond__remove', type: 'button', title: 'Delete', textContent: '🗑',
      onclick: () => { group.items.splice(group.items.indexOf(c), 1); this.redraw(); } });
    const kind = (c.kind === 'compare') ? `node:${this.nodeIdOf(c.topic)}` : c.kind;
    const first = this.select('fi-cond__kind', kind, [
      ...this.deviceOptions(c.topic).map(([v, t]) => [`node:${v}`, t]),
      ['stale', 'No reading from'], ['all', 'All of'], ['any', 'Any of'],
    ], (v) => { this.changeKind(c, group, v); this.redraw(); });
    if ((c.kind === 'all') || (c.kind === 'any')) {
      return el('div', { class: 'fi-cond' }, [el('div', { class: 'fi-cond__row' }, [first, remove]), this.renderGroupBody(c, group)]);
    }
    if (c.kind === 'stale') {
      return el('div', { class: 'fi-cond' }, [el('div', { class: 'fi-cond__row' }, [
        first,
        this.select('fi-cond__device', this.nodeIdOf(c.topic), this.deviceOptions(c.topic),
          (v) => { const t = this.topicsOf(v)[0]; c.topic = t ? t.topicPath : c.topic; this.redraw(); }, false),
        this.readingSelect(c.topic, (v) => { c.topic = v; }),
        el('span', { textContent: 'for' }),
        this.number(c.minutes, (v) => { c.minutes = v; }, '1'),
        el('span', { textContent: 'min' }),
        remove,
      ])]);
    }
    if (this.isOnOff(c.topic) && (c.rhs.topic === undefined)) {
      return el('div', { class: 'fi-cond' }, [el('div', { class: 'fi-cond__row' }, [
        first,
        this.readingSelect(c.topic, (v) => { this.setTopic(c, v); this.redraw(); }),
        this.select('fi-ruleform__op', c.op, [['>', 'Is on'], ['<', 'Is off']], (v) => { c.op = v; }),
        remove,
      ])]);
    }
    const mt = this.projectMt.findTopic ? this.projectMt.findTopic(c.topic) : null;
    const units = el('span', { class: 'fi-ruleform__units', i8n: false, textContent: mt ? unitSuffix(mt.units).trim() : '' });
    const against = (c.rhs.topic === undefined) ? 'number' : `node:${this.nodeIdOf(c.rhs.topic)}`;
    return el('div', { class: 'fi-cond' }, [el('div', { class: 'fi-cond__row' }, [
      first,
      this.readingSelect(c.topic, (v) => { this.setTopic(c, v); this.redraw(); }),
      this.select('fi-ruleform__op', c.op, [['<', 'Below'], ['>', 'Above']], (v) => { c.op = v; }),
      this.select('fi-cond__against', against, [['number', 'Number'],
        ...this.deviceOptions(c.rhs.topic).map(([v, t]) => [`node:${v}`, t])], (v) => {
        if (v === 'number') c.rhs = { value: null };
        else { const t = this.topicsOf(v.slice(5))[0]; c.rhs = { topic: t ? t.topicPath : '', offset: 0 }; }
        this.redraw();
      }),
      ...((c.rhs.topic === undefined)
        ? [this.number(c.rhs.value, (v) => { c.rhs.value = v; })]
        : [this.readingSelect(c.rhs.topic, (v) => { c.rhs.topic = v; }),
          el('span', { class: 'fi-when__pm', i8n: false, textContent: '+' }),
          this.number(c.rhs.offset || '', (v) => { c.rhs.offset = v; })]),
      units,
      el('span', { class: 'fi-when__hyst', title: 'Hysteresis' }, [
        el('span', { class: 'fi-when__pm', i8n: false, textContent: '±' }),
        this.number(c.hysteresis || '', (v) => { c.hysteresis = v; }, '0', 'Hysteresis'),
      ]),
      remove,
    ])]);
  }
  changeKind(c, group, v) {
    const i = group.items.indexOf(c);
    if (v.startsWith('node:')) {
      const nodeId = v.slice(5);
      if (c.kind === 'compare') { const t = this.topicsOf(nodeId)[0]; if (t) this.setTopic(c, t.topicPath); }
      else group.items[i] = this.newCompare(nodeId);
    } else if (v === 'stale') {
      const t = c.topic || (this.newCompare().topic);
      group.items[i] = { kind: 'stale', topic: t, minutes: 60 };
    } else if ((c.kind === 'all') || (c.kind === 'any')) {
      c.kind = v;
    } else {
      group.items[i] = { kind: v, items: [c] };
    }
  }

  // [value, text] for each device, and the one a rule names even if it has not reported yet
  deviceOptions(topic) {
    const opts = this.devices.map((n) => [n.nodeId, n.usableName]);
    const nodeId = this.nodeIdOf(topic);
    if (nodeId && !opts.some(([v]) => v === nodeId)) opts.push([nodeId, nodeId]);
    return opts;
  }
  readingSelect(topic, set) {
    const opts = this.topicsOf(this.nodeIdOf(topic))
      .map((mt) => [mt.topicPath, `${getString(mt.groupName)}: ${getString(mt.name)}`]);
    if (topic && !opts.some(([v]) => v === topic)) opts.push([topic, topic.split('/').slice(3).join('/')]);
    return this.select('fi-cond__reading', topic, opts, set, false);
  }
  // Device and reading names are not to be translated; the words in the other lists are
  select(cls, value, options, onchange, translate = true) {
    return el('select', { class: cls, 'data-value': value ?? '', onchange: (ev) => onchange(ev.target.value) },
      options.map(([v, t]) => el('option', { value: v, textContent: t, i8n: translate && !String(v).startsWith('node:') })));
  }
  number(value, set, min, title) {
    return el('input', { class: 'fi-ruleform__value', type: 'number', step: 'any', inputmode: 'decimal',
      ...(min !== undefined ? { min } : {}), ...(title ? { title } : {}),
      value: ((value === null) || (value === undefined)) ? '' : String(value),
      onchange: (ev) => set(ev.target.value) });
  }

  async save() {
    const permission = askPermission();
    this.keepFields();
    const host = this.closest('mqtt-projectrules');
    let definition;
    try {
      definition = ruleDefinition(this.state.model);
      if (!Number.isFinite(this.state.rule.cooldown_s) || (this.state.rule.cooldown_s < 0)) throw new Error(getString('Enter a number'));
    } catch (err) {
      if (host) host.say(err.message, true);
      return;
    }
    const r = this.state.rule;
    const body = {
      org: this.projectMt.organization, project: this.projectMt.project, definition,
      label: r.label.trim(), icon: r.icon, notify_cleared: r.notify_cleared, cooldown_s: r.cooldown_s, enabled: r.enabled,
    };
    this.state.elements.save.disabled = true;
    const ok = host ? await host.persist(this.state.id, body, permission) : false;
    if (this.state.elements.save) this.state.elements.save.disabled = false;
    if (ok) this.dispatchEvent(new CustomEvent('frugaliot:ruleeditdone', { bubbles: true }));
  }
}
customElements.define('mqtt-ruleeditor', MqttRuleEditor);

// ===== a project's back =====

// This browser, every browser of this person, a test, and every rule in the project - with
// "send to me" on each, and for an administrator who else it goes to (N-12)
class MqttProjectRules extends RulesElement {
  constructor() {
    super();
    this.onEditDone = this.onEditDone.bind(this);
  }
  get projectMt() { return this.mt; }

  render0() {
    if (!this.projectMt) return null;
    const e = this.state.elements;
    this.addEventListener('frugaliot:ruleeditdone', this.onEditDone);
    const result = [
      el('h4', { class: 'fi-section__title', textContent: 'This browser' }),
      e.here = el('div', { class: 'fi-rules__here' }),
      el('h4', { class: 'fi-section__title', textContent: 'Browsers' }),
      e.browsers = el('div', { class: 'fi-rules__browsers' }),
      el('button', { class: 'fi-btn', type: 'button', textContent: 'Send test', onclick: () => this.test() }),
      el('h4', { class: 'fi-section__title fi-rules__head' }, [
        el('span', { textContent: 'Notifications' }),
        // No polling: a page many people leave open asks only when someone wants to know (N-14)
        el('button', { class: 'fi-btn', type: 'button', title: 'Refresh', textContent: '⟳',
          onclick: () => this.projectMt.fetchNotifications() }),
        e.add = el('button', { class: 'fi-btn', type: 'button', title: 'New notification', textContent: '+',
          onclick: () => this.editRule({}) }),
      ]),
      e.message = el('div', { class: 'fi-rules__message', i8n: false, 'aria-live': 'polite' }),
      e.editor = el('mqtt-ruleeditor', { hidden: true }),
      e.list = el('div', { class: 'fi-rules__list' }, this.listContent()),
    ];
    e.editor.mt = this.projectMt;
    this.refreshPush();
    return result;
  }
  // From the + here, a ✎ in the list, or a device's back (frugaliot:ruleedit)
  editRule(rule) {
    const e = this.state.elements;
    if (!e.editor) return;
    e.editor.hidden = false;
    e.editor.load(rule);
    this.say('');
    if (e.editor.scrollIntoView) e.editor.scrollIntoView({ block: 'nearest' }); // jsdom has none
  }
  onEditDone() {
    const e = this.state.elements;
    e.editor.hidden = true;
    e.editor.replaceChildren();
  }
  refreshList() {
    if (this.state.elements.list) this.state.elements.list.replaceChildren(...this.listContent());
  }
  listContent() {
    const rules = this.projectMt.notifications;
    if (!rules.length) return [el('p', { class: 'fi-rules__none', textContent: 'No notifications yet - add one on a device' })];
    return rules.map((r) => el('div', { class: 'fi-rules__item' }, [
      ruleRow(r, [
        (r.may_edit && ruleModel(r.definition)) ? el('button', {
          class: 'fi-btn fi-rule__edit', type: 'button', title: 'Edit', textContent: '✎', onclick: () => this.editRule(r) }) : null,
        deleteButton(r, this.projectMt, (m) => this.say(m, true)),
      ].filter(Boolean)),
      el('div', { class: 'fi-rules__devices' }, [
        ...this.devicesOf(r),
        el('button', { class: 'fi-btn fi-rules__me', type: 'button',
          textContent: r.subscribed ? 'Stop sending to me' : 'Send to me', onclick: () => this.sendToMe(r) }),
      ]),
      r.subscribers ? this.renderSubscribers(r) : null,
    ].filter(Boolean)));
  }
  // An administrator's: who it goes to, each removable, and anyone else who may read it to add
  renderSubscribers(r) {
    const box = el('div', { class: 'fi-rules__subscribers' }, [
      el('span', { textContent: 'Sent to' }),
      ...r.subscribers.map((s) => el('span', { class: 'fi-rules__person' }, [
        el('span', { i8n: false, textContent: s.name }),
        el('button', { class: 'fi-btn', type: 'button', title: 'Remove', textContent: '✕',
          onclick: () => this.subscriber('DELETE', r, s.id) }),
      ])),
    ]);
    const add = el('button', { class: 'fi-btn', type: 'button', textContent: 'Add person', onclick: async () => {
      let people = [];
      try { people = await api('GET', `/${r.id}/people`); } catch (err) { this.say(err.message, true); return; }
      if (!people.length) { add.replaceWith(el('span', { class: 'fi-rules__none', textContent: 'None' })); return; }
      add.replaceWith(el('select', { class: 'fi-rules__people', onchange: (ev) => ev.target.value && this.subscriber('POST', r, Number(ev.target.value)) }, [
        el('option', { value: '', textContent: 'Add person' }),
        ...people.map((p) => el('option', { value: String(p.id), i8n: false, textContent: p.name })),
      ]));
    } });
    box.append(add);
    return box;
  }
  async subscriber(method, r, userId) {
    try {
      if (method === 'DELETE') await api('DELETE', `/${r.id}/subscribers/${userId}`);
      else await api('POST', `/${r.id}/subscribers`, { user_id: userId });
    } catch (err) { this.say(err.message, true); }
    this.projectMt.fetchNotifications();
  }
  async sendToMe(r) {
    // Asked in the click, as when saving: being sent it is no use if this browser cannot show it
    const permission = r.subscribed ? null : askPermission();
    try {
      if (r.subscribed) await api('DELETE', `/${r.id}/subscribers/me`);
      else {
        if ((pushAvailability() === 'ready') && (permission || (Notification.permission === 'granted'))) {
          try { await enablePush(permission || Promise.resolve(Notification.permission)); } catch (err) { this.say(err.message, true); }
        }
        await api('POST', `/${r.id}/subscribers`, {});
      }
    } catch (err) { this.say(err.message, true); }
    this.projectMt.fetchNotifications();
    this.refreshPush();
  }
  // Each device a rule reads, as a link to its card
  devicesOf(r) {
    const nodeIds = [...new Set((r.topics || []).map((t) => t.split('/')[2]))];
    return nodeIds.map((nodeId) => {
      const nodeMt = this.projectMt.nodes[nodeId];
      return el('button', { class: 'fi-linkbtn', type: 'button', i8n: false,
        textContent: nodeMt ? nodeMt.usableName : nodeId,
        onclick: () => document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId } })) });
    });
  }

  async refreshPush() {
    const e = this.state.elements;
    const availability = pushAvailability();
    let sub = null;
    try { sub = await currentSubscription(); } catch (err) { /* treated as off */ }
    e.here.replaceChildren(...((availability !== 'ready')
      ? [el('span', { textContent: AVAILABILITY_TEXT[availability] })]
      : [
        el('span', { textContent: sub ? 'On' : 'Off' }),
        el('button', { class: 'fi-btn', type: 'button', textContent: sub ? 'Turn off' : 'Turn on',
          onclick: () => this.setPush(!sub) }),
      ]));
    let browsers = [];
    try { browsers = await api('GET', '/push'); } catch (err) { /* none to show */ }
    e.browsers.replaceChildren(...(browsers.length ? browsers.map((b) => el('div', { class: 'fi-field' }, [
      el('span', { class: 'fi-field__label', i8n: false, textContent: browserName(b.user_agent) }),
      el('span', { class: 'fi-field__value', i8n: false,
        textContent: b.last_error ? `⚠ ${b.last_error}` : (b.last_ok ? relativeTime(nowMs() - b.last_ok) : '') }),
      el('button', { class: 'fi-btn', type: 'button', title: 'Remove', textContent: '🗑',
        onclick: () => this.removeBrowser(b.id) }),
    ])) : [el('p', { class: 'fi-rules__none', textContent: 'None' })]));
  }
  async setPush(on) {
    // Asked before anything is awaited - see enablePush
    const permission = on ? Notification.requestPermission() : null;
    try {
      if (on) await enablePush(permission); else await disablePush();
      this.say('');
    } catch (err) {
      this.say(err.message, true);
    }
    this.refreshPush();
  }
  async removeBrowser(id) {
    try { await api('POST', '/push/remove', { id }); } catch (err) { this.say(err.message, true); }
    this.refreshPush();
  }
  async test() {
    try {
      const { sent } = await api('POST', '/push/test');
      this.say(sent ? getStringWith('Test sent to %s browsers', String(sent)) : getString('No browser to send to'), !sent);
    } catch (err) {
      this.say(err.message, true);
    }
    this.refreshPush();
  }
}
customElements.define('mqtt-projectrules', MqttProjectRules);

export { MqttNodeRules, MqttProjectRules, MqttRuleEditor, ruleModel, ruleDefinition, ICONS, openFromNotification, simpleRule, simpleDefinition, pushAvailability, browserName, keyBytes };
