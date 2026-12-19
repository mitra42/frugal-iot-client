/*
 * Frugal IoT client - the device card: one card per device, in three modes.
 *
 *   summary  a line: is it alive, and roughly what is it saying
 *   front    the readings and controls that matter, watchable at a glance
 *   back     settings and background - see CARDS_UX.md section 3
 *
 * Light DOM, not shadow DOM (CARDS_UX.md O-2), so the card is styled from frugaliot.css like any
 * other page content. That means it must render every one of its own children - renderAndReplace
 * clears its render root, and <slot> means nothing here.
 *
 * Everything it displays comes from getters on the data tree (nodeMt.summaryChips, .frontRows,
 * .status), never from walking the tree itself. If this file starts traversing groups and topics,
 * the logic has been put in the wrong place.
 */
import { HTMLElementExtendedMinimum } from '/node_modules/html-element-extended/htmlelementextended.js';

// The cards render into the light DOM, which needs html-element-extended 0.1.7 or later. An older
// copy - or a stale cached one, since /node_modules is served immutable for a day - fails as
// "Cannot read properties of null (reading 'append')" deep inside renderAndReplace, which says
// nothing about the cause. Say it here instead.
if (!('renderRoot' in HTMLElementExtendedMinimum.prototype)) {
  console.error('html-element-extended is too old for the cards: no renderRoot, so light-DOM '
    + 'elements cannot render. If it is linked, the browser is probably holding a cached copy - '
    + 'reload ignoring the cache.');
}
import { el, getString, hasCapability, ImagesUrl, isEditableTarget, relativeTime, server_config, XXX } from './core.js';
import { renderNetwork } from './network.js';
import './map.js';  // mqtt-map: small; the Leaflet it needs is not fetched until a map is opened
import './notifications.js';  // mqtt-noderules on a device's back, mqtt-projectrules on the project's

// Shape as well as colour, so status survives sunlight and colour blindness
const STATUS_MARK = { live: '●', stale: '◌', offline: '○', never: '·' };
const STATUS_TEXT = { live: 'Live', stale: 'Not reported recently', offline: 'Offline', never: 'Never seen' };
// How often a card re-reads its own status and age. Nothing arrives to prompt it when a device
// stops reporting, which is exactly when the card most needs to change.
const STATUS_TICK_MS = 10000;

class MqttDeviceCard extends HTMLElementExtendedMinimum {
  static get observedAttributes() { return ['mode', 'movable']; }
  static get boolAttributes() { return ['movable']; }

  constructor() {
    super();
    this.state.elements = {};
    this.state.mode = 'summary';
    this.onGroupChanged = this.onGroupChanged.bind(this);
    this.onNotificationsChanged = this.onNotificationsChanged.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);
    this.onHighlightOn = this.onHighlightOn.bind(this);
    this.onHighlightOff = this.onHighlightOff.bind(this);
  }

  connectedCallback() {
    super.connectedCallback();
    // Every message fires this, whether or not a widget is bound to the topic, so it is the one signal
    // a card needs. Filtered to this device below.
    document.addEventListener('frugaliot:groupchanged', this.onGroupChanged);
    document.addEventListener('frugaliot:notificationschanged', this.onNotificationsChanged);
    // A device going quiet sends nothing, so nothing would re-render to show it - status and "4s
    // ago" would both sit at whatever they were when the last message arrived. This is the only
    // clock the card needs; status itself is derived, not timed.
    this.state.tick = setInterval(() => this.refresh(), STATUS_TICK_MS);
    // A pending interval keeps node's event loop alive, so a card left attached by a test would
    // hang the run. In a browser setInterval returns a number and this does nothing.
    if (this.state.tick && (typeof this.state.tick.unref === 'function')) this.state.tick.unref();
    this.addEventListener('keydown', this.onKeyDown);
    // Not via el(): EL only assigns onclick, onchange and onsubmit as properties - any other
    // function it is handed goes into el.state and is never wired up at all.
    this.addEventListener('pointerdown', this.onPointerDown);
    // Lights this device's pin on the map (MAPPING_PLAN.md ML-4) - by mouse or keyboard focus
    this.addEventListener('pointerenter', this.onHighlightOn);
    this.addEventListener('pointerleave', this.onHighlightOff);
    this.addEventListener('focusin', this.onHighlightOn);
    this.addEventListener('focusout', this.onHighlightOff);
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:groupchanged', this.onGroupChanged);
    document.removeEventListener('frugaliot:notificationschanged', this.onNotificationsChanged);
    clearInterval(this.state.tick);
    this.removeEventListener('keydown', this.onKeyDown);
    this.removeEventListener('pointerdown', this.onPointerDown);
    this.removeEventListener('pointerenter', this.onHighlightOn);
    this.removeEventListener('pointerleave', this.onHighlightOff);
    this.removeEventListener('focusin', this.onHighlightOn);
    this.removeEventListener('focusout', this.onHighlightOff);
    // Deliberately not endDrag(): reordering re-appends the cards, so the one being dragged is
    // disconnected and reconnected on its very first move. Ending the drag there killed it after a
    // single step, which looked from the outside like dragging not working at all. The drag lives
    // on document listeners so it survives being re-parented, and pointerup is what ends it.
  }
  changeAttribute(name, valueString) {
    const rerender = super.changeAttribute(name, valueString);
    // Tell whoever is arranging these that this one opened or closed, so it can be remembered
    if ((name === 'mode') && this.mt) {
      this.dispatchEvent(new CustomEvent('frugaliot:cardmode', {
        bubbles: true, detail: { nodeId: this.mt.nodeId, mode: valueString },
      }));
    }
    return rerender;
  }
  onGroupChanged(e) {
    if (e.detail && (e.detail.nodeMt === this.mt)) this.refresh();
  }
  onNotificationsChanged(e) {
    if (this.mt && e.detail && (e.detail.projectMt === this.mt.projectMt)) this.refresh();
  }
  // Not on touch: a tap already opens the card, and a ring left behind on the map would just be noise
  onHighlightOn(e) {
    if ((e.pointerType === 'touch') || !this.mt) return;
    document.dispatchEvent(new CustomEvent('frugaliot:highlight', { detail: { nodeId: this.mt.nodeId } }));
  }
  onHighlightOff(e) {
    if (e.pointerType === 'touch') return;
    document.dispatchEvent(new CustomEvent('frugaliot:highlight', { detail: { nodeId: null } }));
  }

  get nodeMt() { return this.mt; }
  get mode() { return this.state.mode || 'summary'; }
  set mode(m) { this.setAttribute('mode', m); }

  // How long since it last said anything. Shown whenever it is not live, because that is exactly
  // when someone needs to know.
  get ageText() {
    const age = this.nodeMt.age;
    return (age === null) ? getString('Never seen') : relativeTime(age);
  }
  // Just the icon on the summary - it is a glanceable view, and the level is in the icon's shape.
  // The percentage is on the title, and appears as text on the front.
  renderBattery() {
    const battery = this.nodeMt.battery;
    if (!battery || (battery.level === null)) return null;
    return el('img', {
      class: 'fi-battery',
      src: `${ImagesUrl}Battery${battery.level}.png`,
      alt: `${getString('Battery')} ${battery.percent}%`,
      title: `${battery.mt.formatted} (${battery.percent}%)`,
      i8n: false,
    });
  }

  // Update in place rather than re-rendering: a full render would rebuild any child elements and
  // break their binding to the data tree.
  refresh() {
    const e = this.state.elements;
    const nodeMt = this.nodeMt;
    if (!e.card) return;
    e.card.className = `fi-card fi-card--${this.mode} fi-status-${nodeMt.status}`;
    if (e.status) {
      e.status.textContent = STATUS_MARK[nodeMt.status];
      e.status.setAttribute('title', getString(STATUS_TEXT[nodeMt.status]));
    }
    if (e.name) e.name.textContent = nodeMt.usableName;
    if (e.meta) e.meta.replaceChildren(...this.renderMeta());
    if (e.chips) e.chips.replaceChildren(...this.renderChips());
    if (e.footer) e.footer.replaceChildren(...this.footerContent());
    if (e.location) e.location.replaceChildren(...this.locationContent());
    // Push values into the widgets rather than letting them subscribe, so nothing competes for
    // mt.element - see widgetFor
    (e.widgets || []).forEach(({ row, widget }) => {
      if (row.mt.state.value !== undefined) widget.valueSet(row.mt.state.value);
      widget.parentElement?.classList.toggle('fi-row--outofrange', row.mt.outOfRange);
      widget.parentElement?.classList.toggle('fi-row--invalid', row.mt.invalid);
    });
    // A row can appear or disappear - a sensor starts reporting, a control gets wired
    if (e.rows && (e.widgets.length !== nodeMt.frontRows.filter((r) => r.mt).length)) this.renderAndReplace();
  }

  // One of its rules is true now; the back is where they are (NOTIFICATIONS_PLAN.md N-13)
  renderBell() {
    const active = this.nodeMt.activeNotifications;
    if (!active.length) return null;
    return el('button', {
      class: 'fi-bell', type: 'button', i8n: false, textContent: '🔔',
      title: active.map((r) => r.label || r.text).join(', '),
      onclick: (e) => { e.stopPropagation(); this.mode = 'back'; },
    });
  }

  // A dot the colour the LED is showing, or dark when it is off - the same thing the board itself
  // tells you from across the room
  renderLed() {
    const led = this.nodeMt.led;
    if (!led) return null;
    return el('span', {
      class: `fi-led${led.on ? ' fi-led--on' : ''}`,
      style: led.on ? `background:${led.color};` : '',
      title: `${getString('Built in LED')}: ${led.on ? getString('On') : getString('Off')}`,
    });
  }

  renderMeta() {
    return [
      this.renderBell(),
      this.renderLed(),
      this.renderBattery(),
      (this.nodeMt.status === 'live') ? null : el('span', { class: 'fi-age', i8n: false, textContent: this.ageText }),
    ].filter(Boolean);
  }

  // ===== being moved =====
  //
  // Three ways to reorder, all ending in the same event so the grid decides what it means:
  // the ▲▼ buttons, the keyboard, and dragging. The buttons are not a fallback nobody uses - on a
  // low-end phone they are more reliable than a long-press (D-13).

  requestMove(delta) {
    this.dispatchEvent(new CustomEvent('frugaliot:cardmove', {
      bubbles: true, detail: { nodeId: this.mt.nodeId, delta },
    }));
  }
  requestMoveOver(targetNodeId) {
    if (targetNodeId === this.mt.nodeId) return;
    this.dispatchEvent(new CustomEvent('frugaliot:cardmoveover', {
      bubbles: true, detail: { nodeId: this.mt.nodeId, targetNodeId },
    }));
  }

  renderMoveButtons() {
    if (!this.state.movable) return [];
    return [
      el('button', { class: 'fi-btn fi-btn--move', title: 'Move up', textContent: '▲',
        onclick: (e) => { e.stopPropagation(); this.requestMove(-1); } }),
      el('button', { class: 'fi-btn fi-btn--move', title: 'Move down', textContent: '▼',
        onclick: (e) => { e.stopPropagation(); this.requestMove(1); } }),
    ];
  }

  // Space to pick up, arrows to move, Space or Escape to put down - the same shape as a drag, for
  // someone who cannot make one.
  onKeyDown(e) {
    if (!this.state.movable) return;
    // Space is a character in a text field before it is a pick-up gesture, and Escape/arrows belong
    // to the input too
    if (isEditableTarget(e)) return;
    if (e.key === ' ') {
      e.preventDefault();
      this.setGrabbed(!this.state.grabbed);
      return;
    }
    if (!this.state.grabbed) return;
    if (e.key === 'Escape') { this.setGrabbed(false); return; }
    const delta = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
    if (delta === undefined) return;
    e.preventDefault();
    this.requestMove(delta);
  }
  setGrabbed(on) {
    this.state.grabbed = on;
    this.classList.toggle('fi-grabbed', on);
  }

  // Pointer Events rather than HTML5 drag-and-drop, which is unreliable on Android - the platform
  // this has to work on. Touch needs a hold first, or the page cannot be scrolled.
  onPointerDown(e) {
    if (!this.state.movable || (e.button !== undefined && e.button !== 0)) return;
    // Dragging across a text field selects text; six pixels of that must not lift the card
    if (isEditableTarget(e)) return;
    this.state.drag = { x: e.clientX, y: e.clientY, id: e.pointerId, active: false };
    if (e.pointerType === 'touch') {
      this.state.drag.timer = setTimeout(() => this.beginDrag(e), 400); // hold to lift
    }
    // On document, not on the card: a reorder re-parents the card mid-drag, and listeners on it
    // would go with it
    document.addEventListener('pointermove', this.onPointerMove);
    document.addEventListener('pointerup', this.onPointerUp);
    document.addEventListener('pointercancel', this.onPointerUp);
  }
  beginDrag(e) {
    if (!this.state.drag) return;
    this.state.drag.active = true;
    this.classList.add('fi-dragging');
    // No setPointerCapture: capture is lost the moment the card is re-parented by a reorder, and
    // the document listeners below do the same job without that problem.
  }
  onPointerMove(e) {
    const drag = this.state.drag;
    if (!drag) return;
    if (!drag.active) {
      const moved = Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y);
      if (e.pointerType === 'touch') { if (moved > 10) this.endDrag(); return; } // a scroll, not a drag
      if (moved < 6) return;                                                     // not yet a drag
      this.beginDrag(e);
    }
    // Hit-testing while the dragged card is under the pointer finds the dragged card, so take it
    // out of the way for the one call
    this.style.pointerEvents = 'none';
    const under = document.elementFromPoint(e.clientX, e.clientY);
    this.style.pointerEvents = '';
    const other = under && under.closest && under.closest('mqtt-devicecard');
    if (other && (other !== this) && other.mt) this.requestMoveOver(other.mt.nodeId);
  }
  onPointerUp() { this.endDrag(); }
  endDrag() {
    if (this.state.drag) clearTimeout(this.state.drag.timer);
    this.state.drag = null;
    this.classList.remove('fi-dragging');
    document.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerup', this.onPointerUp);
    document.removeEventListener('pointercancel', this.onPointerUp);
  }

  // ===== front =====
  //
  // Each row is built from a resolved entry of nodeMt.frontRows, and the widgets are the ones the
  // rest of the client already uses. Deliberately NOT bound as mt.element: only one element can hold
  // that at a time, so binding would mean this card fighting a graph or a second card for the
  // same topic. The card pushes new values into its own children in refresh() instead.
  widgetFor(row, extra = {}) {
    const mt = row.mt;
    const common = {
      ...extra,
      topic: mt.topicPath, label: row.label, type: mt.type, color: mt.color,
      value: (mt.state.value === undefined) ? undefined : String(mt.state.value),
      graphable: mt.graphable ? 'true' : undefined,
    };
    const ranged = { ...common };
    if (mt.min !== undefined) ranged.min = String(mt.min);
    if (mt.max !== undefined) ranged.max = String(mt.max);
    let widget;
    switch (mt.display) {
      case 'bar':    widget = el('mqtt-bar', ranged, []); break;
      case 'gauge':  widget = el('mqtt-gauge', ranged, []); break;
      case 'toggle': widget = el('mqtt-toggle', common, []); break;
      case 'slider': widget = el('mqtt-slider', ranged, []); break;
      case 'color':  widget = el('mqtt-color', common, []); break;
      case 'text':   widget = el('mqtt-text', ranged, []); break;
      default:
        XXX(['No widget for display', mt.display, 'on', mt.topicPath]);
        return el('div', { class: 'fi-row__unknown', i8n: false, textContent: `${row.label}: ${mt.formatted}` });
    }
    widget.mt = mt; // Pre-bind so connectedCallback does not fabricate a topic of its own
    return widget;
  }

  renderFrontRow(row) {
    if (row.kind === 'control') {
      // Read-only here: the rule and what it produced. Editing it is the back's job.
      return el('div', { class: 'fi-row fi-row--control' }, [
        el('span', { class: 'fi-row__label', i8n: false, textContent: row.label }),
        el('span', { class: 'fi-row__rule', i8n: false, textContent: row.groupMt.summaryText() }),
      ]);
    }
    const widget = this.widgetFor(row);
    this.state.elements.widgets.push({ row, widget });
    return el('div', {
      class: `fi-row fi-row--${row.kind}${row.mt.outOfRange ? ' fi-row--outofrange' : ''}${row.mt.invalid ? ' fi-row--invalid' : ''}`,
    }, [widget]);
  }

  renderFront() {
    this.state.elements.widgets = [];
    return [
      this.renderHead(),
      this.state.elements.rows = el('div', { class: 'fi-card__rows' },
        this.nodeMt.frontRows.map((row) => this.renderFrontRow(row))),
      this.renderFooter(),
    ];
  }

  // ===== back =====
  //
  // Flat sections in a fixed order - Device, Controls, Readings by module, Advanced - and no
  // drop-downs except Advanced. Someone who has turned a card over wants everything about it
  // (CARDS_UX.md 3.3), so hiding it behind more clicks defeats the point.
  //
  // Editing is not gated yet: the WRITE capability arrives in CARDS_PLAN.md phase 8, and until then
  // this is as editable as the existing UI is.

  section(title, rows) {
    const kept = rows.filter(Boolean);
    if (!kept.length) return null;
    return el('section', { class: 'fi-section' }, [
      el('h4', { class: 'fi-section__title', textContent: title }),
      ...kept,
    ]);
  }
  // One labelled line. `value` may be a string or an element.
  field(label, value) {
    if (value === null || value === undefined || value === '') return null;
    return el('div', { class: 'fi-field' }, [
      el('span', { class: 'fi-field__label', textContent: label }),
      (typeof value === 'string')
        ? el('span', { class: 'fi-field__value', i8n: false, textContent: value })
        : el('span', { class: 'fi-field__value' }, [value]),
    ]);
  }
  // The widget for a topic, labelled by hand rather than by the topic's own name
  widgetForTopic(mt, label, extra) {
    return this.widgetFor({ mt, label, kind: (mt.rw === 'w') ? 'actuator' : 'reading' }, extra);
  }

  renderDeviceSection() {
    const nodeMt = this.nodeMt;
    const fi = nodeMt.groups.frugal_iot;
    const health = nodeMt.groups.health;
    const ota = nodeMt.groups.ota;
    const battery = nodeMt.battery;
    const wifi = health && [health.topics.wifibars, health.topics.wifissid]
      .map((mt) => mt && mt.formatted).filter(Boolean).join(' ');
    // How it reaches the broker - "ESP-NOW esp32-e04075 (cost 3, 2 hops)" - from the network routing
    // leaves (frugal_iot/uplink, cost, hops). Firmware before them publishes none, and shows no line.
    const uplinkMt = fi && fi.topics.uplink;
    const costMt = fi && fi.topics.cost;
    const hopsMt = fi && fi.topics.hops;
    const route = [costMt && costMt.formatted && `cost ${costMt.formatted}`,
      hopsMt && hopsMt.formatted && `${hopsMt.formatted} ${(hopsMt.formatted === '1') ? 'hop' : 'hops'}`]
      .filter(Boolean).join(', ');
    const uplink = uplinkMt && uplinkMt.formatted
      ? (route ? `${uplinkMt.formatted} (${route})` : uplinkMt.formatted) : null;
    return this.section('Device', [
      fi && fi.topics.name ? this.field('Name', this.widgetForTopic(fi.topics.name, '')) : null,
      fi && fi.topics.description ? this.field('Description', this.widgetForTopic(fi.topics.description, '')) : null,
      (nodeMt.locationMt || nodeMt.location)
        ? this.field('Location', this.state.elements.location = el('span', { class: 'fi-location' }, this.locationContent()))
        : null,
      this.field('Node ID', nodeMt.nodeId),
      this.field('Last seen', this.ageText),
      battery ? this.field('Battery', `${battery.mt.formatted} (${battery.percent}%)`) : null,
      wifi ? this.field('WiFi', wifi) : null,
      uplink ? this.field('Uplink', uplink) : null,
      ota && ota.topics.key ? this.field('OTA Key', ota.topics.key.state.value) : null,
    ]);
  }

  // Set on the project's map rather than in the card: a map would fight the flip's fixed box (M-9).
  // GPS has no 📍 - a device that locates itself would only move the pin back (M-3).
  locationContent() {
    const nodeMt = this.nodeMt;
    const loc = nodeMt.location;
    const locationMt = nodeMt.locationMt;
    const gps = loc && (loc.source === 'gps');
    return [
      loc ? el('span', { i8n: false, textContent: `${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}` })
        : el('span', { class: 'fi-location__none', textContent: 'Not set' }),
      gps ? el('span', { class: 'fi-location__note', textContent: 'From GPS' })
        : (locationMt && locationMt.pending) ? el('span', { class: 'fi-location__note', textContent: 'Pending' })
        : null,
      (!gps && locationMt && locationMt.canWrite) ? el('button', {
        class: 'fi-btn fi-location__pick', type: 'button', title: 'Set location', textContent: '📍',
        onclick: (e) => {
          e.stopPropagation();
          document.dispatchEvent(new CustomEvent('frugaliot:locationpick', { detail: { nodeId: nodeMt.nodeId } }));
        },
      }) : null,
    ].filter(Boolean);
  }

  // The compact form from dashboard_example: [>] [32.0] ± [3.0], rather than a labelled row each
  // for direction, limit and hysteresis (D-19).
  renderControlSection(groupId, groupMt) {
    const t = groupMt.topics;
    const hyst = t.hysteresis;
    const when = [t.greater, t.limit, hyst].some(Boolean) ? el('div', { class: 'fi-when' }, [
      t.greater ? this.compact(t.greater, { labels: '<,>' }) : null,
      t.limit ? this.compact(t.limit, {}) : null,
      // The ± and its value are one item, so a wrap cannot leave the symbol stranded on the line
      // above the number it belongs to
      hyst ? el('span', { class: 'fi-when__hyst' }, [
        el('span', { class: 'fi-when__pm', i8n: false, textContent: '±' }),
        this.compact(hyst, {}),
      ]) : null,
    ].filter(Boolean)) : null;
    // Any other control - a display's inputs, Blinken's timings - gets a plain row per topic, or its
    // section came out empty and was dropped, leaving nothing to wire (control_lcd_ht did exactly that)
    const laidOut = ['now', 'greater', 'limit', 'hysteresis', 'out', 'manual'];
    const others = Object.entries(t).filter(([leaf]) => !laidOut.includes(leaf)).map(([, mt]) => {
      const widget = this.widgetForTopic(mt, '', mt.wireable ? { wiring: 'open' } : {});
      this.state.elements.widgets.push({ row: { mt }, widget });
      return this.field(mt.name, widget);
    });
    return this.section(groupMt.state.name || groupId, [
      t.now ? this.field('Input', this.widgetForTopic(t.now, '', { wiring: 'open' })) : null,
      when ? this.field('When', when) : null,
      t.out ? this.field('Output', this.widgetForTopic(t.out, '', { wiring: 'open' })) : null,
      t.manual ? this.field('Manual', this.widgetForTopic(t.manual, '')) : null,
      ...others,
    ]);
  }
  // A bare input with no label of its own, for the inline "when" row
  compact(mt, extra) {
    const widget = el(mt.type === 'bool' ? 'mqtt-toggle' : 'mqtt-text', {
      topic: mt.topicPath, label: '', type: mt.type, wiring: 'none',
      value: (mt.state.value === undefined) ? undefined : String(mt.state.value),
      ...extra,
    }, []);
    widget.mt = mt;
    this.state.elements.widgets.push({ row: { mt }, widget });
    return widget;
  }

  renderReadingSection(groupId, groupMt) {
    return this.section(groupMt.state.name || groupId,
      Object.values(groupMt.topics).map((mt) => {
        const widget = this.widgetForTopic(mt, mt.name);
        this.state.elements.widgets.push({ row: { mt }, widget });
        return el('div', {
          class: `fi-field fi-field--reading${mt.outOfRange ? ' fi-row--outofrange' : ''}${mt.invalid ? ' fi-row--invalid' : ''}`,
        }, [widget]);
      }));
  }

  // Anything the device publishes that modules.yaml does not describe. Shown, not swallowed:
  // developers add modules, and until the schema catches up this is the only place the readings
  // appear at all.
  renderUnrecognisedSection() {
    const unknown = this.nodeMt.unrecognisedTopics;
    if (!unknown.length) return null;
    return this.section('Not in the schema',
      unknown.map((u) => this.field(u.twig, String(u.value))));
  }

  // The rules that read this device, and a form for one more (NOTIFICATIONS_PLAN.md N-6). Not for a
  // device with nothing to compare and no rules - the section would be empty.
  renderNotificationsSection() {
    const nodeMt = this.nodeMt;
    if (!nodeMt.projectMt || (!nodeMt.notifiableTopics.length && !nodeMt.notifications.length)) return null;
    const rules = el('mqtt-noderules');
    rules.mt = nodeMt;
    return this.section('Notifications', [rules]);
  }

  // The one thing still collapsed: paths and internals, for debugging rather than for the field
  renderAdvanced() {
    const nodeMt = this.nodeMt;
    return el('details', { class: 'fi-advanced' }, [
      el('summary', { textContent: getString('Advanced') }),
      this.field('Topic', nodeMt.topicPath),
      this.field('OTA Key', nodeMt.otaKey),
      this.field('Reporting every', nodeMt.expectedInterval
        ? `${Math.round(nodeMt.expectedInterval / 1000)}s` : getString('Unknown')),
    ]);
  }

  get backGroups() {
    const nodeMt = this.nodeMt;
    return nodeMt.orderedGroupIds
      .map((groupId) => [groupId, nodeMt.groups[groupId]])
      .filter(([groupId]) => (groupId !== 'frugal_iot') && !nodeMt.isStatusStripGroup(groupId));
  }

  renderBack() {
    this.state.elements.widgets = [];
    const groups = this.backGroups;
    return [
      this.renderHead(),
      el('div', { class: 'fi-card__sections' }, [
        this.renderDeviceSection(),
        ...groups.filter(([id]) => id.startsWith('control')).map(([id, g]) => this.renderControlSection(id, g)),
        ...groups.filter(([id]) => !id.startsWith('control')).map(([id, g]) => this.renderReadingSection(id, g)),
        this.renderUnrecognisedSection(),
        this.renderNotificationsSection(),
        this.renderAdvanced(),
      ].filter(Boolean)),
    ];
  }

  // Same gesture as the icon on a reading's widget: this series joins the shared graph panel
  // (D-11). Its own class, not the widgets' .icon - that one floats right and doubles in size
  // below 1001px, which is sized for a node/group page rather than a card.
  graphIcon(mt) {
    if (!mt.graphable) return null;
    return el('button', {
      class: 'fi-graphbtn', type: 'button', title: 'Graph',
      onclick: (e) => { e.stopPropagation(); mt.createGraph(); },
    }, [el('img', { class: 'fi-graphbtn__icon', src: `${ImagesUrl}icon_graph.svg`, alt: 'Graph' })]);
  }

  // Battery and last-seen, small and grey, always present. Battery feeds the status strip rather
  // than a front row, so the icon here is the only way to graph it at all - see CARDS_UX.md D-52.
  renderFooter() {
    return this.state.elements.footer = el('div', { class: 'fi-card__foot' }, this.footerContent());
  }
  // Separate from renderFooter because refresh() replaces the children of the footer already in the
  // page: calling renderFooter there would repoint state.elements.footer at a detached element and
  // every later refresh would update that instead, freezing the age in the page.
  footerContent() {
    const battery = this.nodeMt.battery;
    return [
      battery ? el('span', { class: 'fi-foot__battery' }, [
        el('span', { i8n: false, textContent: battery.mt.formatted }),
        this.graphIcon(battery.mt),
      ].filter(Boolean)) : null,
      el('span', { class: 'fi-foot__age', i8n: false, textContent: this.ageText }),
    ].filter(Boolean);
  }

  renderChips() {
    return this.nodeMt.summaryChips.map((chip) =>
      el('span', { class: 'fi-chip', i8n: false, textContent: chip.text }));
  }

  renderHead() {
    const nodeMt = this.nodeMt;
    return el('div', { class: 'fi-card__head' }, [
      this.state.elements.status = el('span', {
        class: 'fi-status',
        textContent: STATUS_MARK[nodeMt.status], title: STATUS_TEXT[nodeMt.status],
      }),
      this.state.elements.name = el('span', { class: 'fi-card__name', i8n: false, textContent: nodeMt.usableName }),
      this.state.elements.meta = el('span', { class: 'fi-card__meta' }, this.renderMeta()),
      ...this.renderMoveButtons(),
      ...((this.mode === 'summary') ? [] : [
        // No gear on the back - that is where the gear goes, so it would do nothing
        (this.mode === 'front') ? el('button', {
          class: 'fi-btn', title: 'Settings', textContent: '⚙',
          onclick: (e) => { e.stopPropagation(); this.mode = 'back'; },
        }) : null,
        // A close mark, not a chevron - "⌄" reads as "there is more below", the opposite of what it
        // does. It returns to wherever you came from: the front from the back, the summary from the
        // front.
        el('button', {
          class: 'fi-btn fi-btn--close', title: 'Collapse', textContent: '✕',
          onclick: (e) => { e.stopPropagation(); this.mode = (this.mode === 'back') ? 'front' : 'summary'; },
        }),
      ].filter(Boolean)),
    ]);
  }

  renderSummary() {
    return [
      this.renderHead(),
      this.state.elements.chips = el('div', { class: 'fi-card__chips' }, this.renderChips()),
    ];
  }

  render() {
    if (!this.mt) return null; // Not bound to a device yet
    this.state.elements = {};
    // front and back are built next - see CARDS_PLAN.md phase 5, which does the modes in order.
    // Until then every mode shows the summary, so the mode attribute and its class are already real.
    const body = (this.mode === 'summary') ? this.renderSummary()
      : (this.mode === 'back') ? this.renderBack()
      : this.renderFront();
    if (this.state.movable && !this.hasAttribute('tabindex')) this.setAttribute('tabindex', '0');
    return this.state.elements.card = el('div', {
      class: `fi-card fi-card--${this.mode} fi-status-${this.nodeMt.status}`,
      onclick: () => {
        if (this.mode === 'summary') this.mode = 'front'; // only the summary is one target
        // The map brings this device into view (MAPPING_PLAN.md ML-4)
        document.dispatchEvent(new CustomEvent('frugaliot:cardclick', { detail: { nodeId: this.mt.nodeId } }));
      },
    }, body);
  }
}
customElements.define('mqtt-devicecard', MqttDeviceCard);


/* ===========================================================================
 * Layout store
 *
 * Which cards are in what order, and which are open. Local presentation, not a change to anything
 * in the system, so it stays in this browser and needs no WRITE capability (CARDS_UX.md 10.2).
 *
 * Every access is wrapped: localStorage throws outright in some private-browsing modes, and a
 * storage failure must degrade to "no remembered layout", never to a broken grid.
 * ======================================================================== */
const LAYOUT_VERSION = 1;
const layoutDefault = () => ({ v: LAYOUT_VERSION, order: [], mode: {} });

function layoutKey(projectMt) {
  return `frugaliot:layout:v${LAYOUT_VERSION}:${projectMt.twig}`;
}
function layoutLoad(projectMt) {
  try {
    const raw = localStorage.getItem(layoutKey(projectMt));
    if (!raw) return layoutDefault();
    const parsed = JSON.parse(raw);
    // A layout written by a future version, or by something else entirely, is not ours to read
    if (!parsed || (parsed.v !== LAYOUT_VERSION)) return layoutDefault();
    return { v: LAYOUT_VERSION, order: Array.isArray(parsed.order) ? parsed.order : [],
             mode: (parsed.mode && typeof parsed.mode === 'object') ? parsed.mode : {} };
  } catch (e) {
    return layoutDefault();
  }
}
// A card asked to open that is not there yet: remembered open, unless it was left on its back. true if changed
function layoutOpen(layout, nodeId) {
  if ((layout.mode[nodeId] || 'summary') !== 'summary') return false;
  layout.mode[nodeId] = 'front';
  return true;
}
function layoutSave(projectMt, layout) {
  try {
    localStorage.setItem(layoutKey(projectMt), JSON.stringify(layout));
    return true;
  } catch (e) {
    return false; // Out of quota, or storage blocked - the grid still works, it just forgets
  }
}

/* ===========================================================================
 * The grid
 *
 * Renders once (render0) and mutates in place afterwards, because a light-DOM element's
 * renderAndReplace clears its own children - which here are the cards. See CARDS_PLAN.md phase 1.
 * ======================================================================== */
class MqttDeviceGrid extends HTMLElementExtendedMinimum {
  constructor() {
    super();
    this.state.cards = new Map();  // nodeId -> mqtt-devicecard
    this.onTopicsChanged = this.onTopicsChanged.bind(this);
    this.onCardMove = this.onCardMove.bind(this);
    this.onCardMoveOver = this.onCardMoveOver.bind(this);
    this.onModeChanged = this.onModeChanged.bind(this);
    this.onCardOpen = this.onCardOpen.bind(this);
    this.onHighlight = this.onHighlight.bind(this);
  }

  connectedCallback() {
    super.connectedCallback();
    // Nodes arrive over time, so the order has to be applied per arrival rather than once (O-10)
    document.addEventListener('frugaliot:topicschanged', this.onTopicsChanged);
    document.addEventListener('frugaliot:cardopen', this.onCardOpen);
    document.addEventListener('frugaliot:highlight', this.onHighlight);
    this.addEventListener('frugaliot:cardmove', this.onCardMove);
    this.addEventListener('frugaliot:cardmoveover', this.onCardMoveOver);
    this.addEventListener('frugaliot:cardmode', this.onModeChanged);
    this.sync();
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:topicschanged', this.onTopicsChanged);
    document.removeEventListener('frugaliot:cardopen', this.onCardOpen);
    document.removeEventListener('frugaliot:ruleedit', this.onRuleEdit);
    document.removeEventListener('frugaliot:highlight', this.onHighlight);
  }
  onTopicsChanged() { this.sync(); }
  // From a pin on the map. A card already open stays as it is - flipping someone's back away would lose their place.
  onCardOpen(e) {
    const nodeId = e.detail && e.detail.nodeId;
    const card = nodeId && this.state.cards.get(nodeId);
    // Arriving from the organization map, the device may not have announced itself yet: remember it
    // open, as if it had been opened here, for the card that is made when it does
    if (!card) {
      if (nodeId && layoutOpen(this.layout, nodeId)) this.save();
      return;
    }
    if (card.mode === 'summary') card.mode = 'front';
    if (card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' }); // jsdom has none
    card.focus();
  }

  // From a pin, or a card itself - one device at a time, or none
  onHighlight(e) {
    const nodeId = e.detail && e.detail.nodeId;
    this.state.cards.forEach((card, id) => card.classList.toggle('fi-highlight', id === nodeId));
  }

  get projectMt() { return this.mt; }
  get layout() { return this.state.layout || (this.state.layout = layoutLoad(this.projectMt)); }
  save() { layoutSave(this.projectMt, this.layout); }

  render0() {
    return el('div', { class: 'fi-grid__hint', hidden: true }); // Cards are appended, not rendered
  }

  // The order cards should appear in: remembered ones first, in the remembered order, then any the
  // layout has not seen. A device retired since the layout was saved simply is not there any more.
  orderedNodeIds() {
    if (!this.projectMt) return [];
    const known = Object.keys(this.projectMt.nodes);
    const remembered = this.layout.order.filter((id) => known.includes(id));
    return remembered.concat(known.filter((id) => !remembered.includes(id)));
  }

  // Add cards for devices that have appeared, and put every card in its place. Called on each
  // arrival, so a device discovered late lands where the layout says rather than at the end.
  sync() {
    if (!this.projectMt) return;
    const order = this.orderedNodeIds();
    order.forEach((nodeId) => {
      if (!this.state.cards.has(nodeId)) this.state.cards.set(nodeId, this.makeCard(nodeId));
    });
    // Drop cards for devices that are gone, so nothing stale keeps listening
    [...this.state.cards.keys()].filter((id) => !order.includes(id)).forEach((id) => {
      this.state.cards.get(id).remove();
      this.state.cards.delete(id);
    });
    order.forEach((nodeId) => this.append(this.state.cards.get(nodeId))); // append moves in place
  }

  makeCard(nodeId) {
    const nodeMt = this.projectMt.nodes[nodeId];
    const card = el('mqtt-devicecard', { mode: this.initialMode(nodeId), movable: true });
    card.mt = nodeMt;
    return card;
  }
  // A remembered mode, else the front for a project small enough that a grid of summaries would be
  // a wasted screen (D-15). Only decided when the card is made - cards collapsing as siblings
  // arrive would be worse than a stale choice.
  initialMode(nodeId) {
    const remembered = this.layout.mode[nodeId];
    if (remembered) return remembered;
    return (Object.keys(this.projectMt.nodes).length <= 2) ? 'front' : 'summary';
  }

  onModeChanged(e) {
    this.layout.mode[e.detail.nodeId] = e.detail.mode;
    this.save();
  }

  // ===== reordering =====
  //
  // One model, three ways in: the buttons, the keyboard and the pointer drag all end up here, so
  // what happens is testable without needing layout or a pointer.

  get currentOrder() { return this.orderedNodeIds(); }

  moveTo(nodeId, index) {
    const order = this.currentOrder.filter((id) => id !== nodeId);
    const at = Math.max(0, Math.min(order.length, index));
    order.splice(at, 0, nodeId);
    this.layout.order = order;
    this.save();
    this.sync();
    return order;
  }
  moveBy(nodeId, delta) {
    const order = this.currentOrder;
    const from = order.indexOf(nodeId);
    if (from === -1) return order;
    return this.moveTo(nodeId, from + delta);
  }
  // Put one card where another currently is. The target's index has to be read BEFORE the dragged
  // card is taken out of the list, or dragging downwards never gets anywhere: removing A from
  // [A,B,C] leaves B at index 0, and inserting A at 0 puts it straight back.
  moveOver(nodeId, targetNodeId) {
    const at = this.currentOrder.indexOf(targetNodeId);
    return (at === -1) ? this.currentOrder : this.moveTo(nodeId, at);
  }

  onCardMoveOver(e) {
    e.stopPropagation();
    this.moveOver(e.detail.nodeId, e.detail.targetNodeId);
  }
  onCardMove(e) {
    e.stopPropagation();
    this.moveBy(e.detail.nodeId, e.detail.delta);
    // Keep the focus on the card that moved, or a run of presses walks away from it
    const card = this.state.cards.get(e.detail.nodeId);
    if (card) card.focus();
  }
}
customElements.define('mqtt-devicegrid', MqttDeviceGrid);



/* ===========================================================================
 * The project: a grid of device cards on the front, the administration on the back.
 *
 * The card metaphor one level up (CARDS_UX.md 11). What used to be <mqtt-admin>'s tabs are cards
 * here, each shown only if the user's capabilities allow it - and the gear is omitted entirely when
 * that leaves nothing, rather than opening an empty back (D-29).
 * ======================================================================== */

// Which admin card needs which capability. Deliberately the same gating the tabs already had:
// widening who can see an organization's inventory is not something a card redesign should do.
const ADMIN_CARDS = [
  // No capability: connection and organization details are reference information, useful to anyone
  // looking at the project, and the natural home for more of the same later - bridge status and so
  // on. It also means the project's back is never empty, so the gear is always offered.
  { section: 'info',  title: 'Info',            capability: null, own: true },
  // How each device reaches the broker, as a tree - anyone who can see the devices can see this
  { section: 'network', title: 'Network',       capability: null, own: true },
  // READ: anyone who can see a reading may ask to be told about it (NOTIFICATIONS_PLAN.md N-7)
  { section: 'notifications', title: 'Notifications', capability: 'READ', own: true },
  // The list is for anyone who can push firmware or flash it; uploading and deleting are OTAUPDATE's.
  { section: 'ota',   title: 'OTA',             capability: ['OTAUPDATE', 'OTAFLASH'] },
  { section: 'otaupload', title: 'OTA Upload',  capability: 'OTAUPDATE' },
  { section: 'flash', title: 'Flash over USB',  capability: 'OTAFLASH' },
  { section: 'admin',    title: 'Permissions',      capability: 'ADMIN' },  // people
  { section: 'projects', title: 'Projects',         capability: 'ADMIN' },
  { section: 'message',  title: 'Publish Message',  capability: 'ADMIN' },
  { section: 'retained', title: 'Retained messages', capability: 'ADMIN' },
  { section: 'nodes',   title: 'Nodes',            capability: 'ADMIN' },
  { section: 'bridges', title: 'Bridges',          capability: 'ADMIN' },
  // READ, not ADMIN: a token shows only what its maker may read, so anyone who can read can make one
  { section: 'grafana', title: 'Grafana',          capability: 'READ' },
  // MCP: an administrator decides whether this organization's readings may go to anyone's AI assistant
  { section: 'mcp',     title: 'AI assistants',    capability: 'MCP' },
  // READ: each person makes their own login. The server needs it for the whole organization, and says so.
  { section: 'opensearch', title: 'OpenSearch',    capability: 'READ' },
  { section: 'forwarders', title: 'Forwarders',    capability: 'ADMIN' },
  { section: 'api',   title: 'API',             capability: 'ADMIN' },
];

function adminCardsFor(org) {
  return ADMIN_CARDS.filter((c) => !c.capability
    || [].concat(c.capability).some((cap) => hasCapability(org, cap)));
}

class MqttProjectBack extends HTMLElementExtendedMinimum {
  static get observedAttributes() { return ['organization']; }

  constructor() {
    super();
    this.state.elements = {};
    this.state.open = {};
    this.onFlashFile = this.onFlashFile.bind(this);
    this.onRuleEdit = this.onRuleEdit.bind(this);
    this.onRouteChanged = this.onRouteChanged.bind(this);
  }
  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('frugaliot:flashfile', this.onFlashFile);
    document.addEventListener('frugaliot:ruleedit', this.onRuleEdit);
    document.addEventListener('frugaliot:groupchanged', this.onRouteChanged);
    document.addEventListener('frugaliot:topicschanged', this.onRouteChanged);
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:flashfile', this.onFlashFile);
    document.removeEventListener('frugaliot:ruleedit', this.onRuleEdit);
    document.removeEventListener('frugaliot:groupchanged', this.onRouteChanged);
    document.removeEventListener('frugaliot:topicschanged', this.onRouteChanged);
    clearTimeout(this.state.redrawPending);
    if (super.disconnectedCallback) super.disconnectedCallback();
  }

  // The OTA card asks; only this knows where the flasher is, and whether its card is open yet.
  onFlashFile(e) {
    const card = this.state.elements.flash;
    if (!card) return; // No OTAFLASH here, so no card - the OTA list should not have offered it
    if (!this.state.open.flash) this.toggle('flash');
    const adminEl = card.querySelector('mqtt-admin');
    if (adminEl) adminEl.flashRemote(e.detail.org, e.detail.path);
    if (card.scrollIntoView) card.scrollIntoView({behavior: 'smooth', block: 'start'}); // jsdom has none
  }

  // A device's back asks for its rule in the editor (NOTIFICATIONS_PLAN.md N-11) - as OTA asks Flash
  onRuleEdit(e) {
    const card = this.state.elements.notifications;
    if (!card || !e.detail) return;
    if (!this.state.open.notifications) this.toggle('notifications');
    const rules = card.querySelector('mqtt-projectrules');
    if (rules) rules.editRule(e.detail.rule || {});
    if (card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' }); // jsdom has none
  }

  // An admin card has a summary and a back, and nothing that makes sense as a front: it is its name
  // until you open it. Seven expanded at once is a wall of forms.
  // The content is built on first open and then kept, so switching between cards does not discard a
  // half-filled form - and an unopened card costs nothing.
  toggle(section) {
    const open = !this.state.open[section];
    this.state.open[section] = open;
    const card = this.state.elements[section];
    const spec = ADMIN_CARDS.find((c) => c.section === section);
    if (open && !card.querySelector('mqtt-admin, .fi-infocard, .fi-networkcard, mqtt-projectrules')) {
      // Info is ours; everything else is a section of the existing admin element, not redesigned (D-30)
      card.append(spec.own ? this.renderOwn(section) : el('mqtt-admin', { section, org: this.state.organization, project: this.getAttribute('project') || undefined }));
    }
    card.classList.toggle('fi-admincard--open', open);
  }

  get projectMt() { return this.mt; }
  renderOwn(section) {
    // Not elements.network, which is the admin card holding it
    if (section === 'network') return (this.state.elements.networkCard = this.renderNetworkCard());
    if (section === 'notifications') {
      const rules = el('mqtt-projectrules');
      rules.mt = this.projectMt;
      return rules;
    }
    return this.renderInfo();
  }
  // A device's box opens its card, as a pin on the map does (NOTIFICATIONS_PLAN.md N-8b)
  renderNetworkCard() {
    return el('div', { class: 'fi-networkcard', onclick: (e) => {
      const box = e.target.closest && e.target.closest('[data-node]');
      if (box) document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId: box.getAttribute('data-node') } }));
    } }, [renderNetwork(this.projectMt)]);
  }
  // Redrawn when a device's uplink, cost or hops changes - at most twice a second, as they come in bursts
  onRouteChanged(e) {
    const groupId = e && e.detail && e.detail.groupId;
    if ((groupId && (groupId !== 'frugal_iot')) || !this.state.open.network || this.state.redrawPending) return;
    this.state.redrawPending = setTimeout(() => {
      this.state.redrawPending = null;
      const card = this.state.elements.networkCard;
      if (card) card.replaceChildren(renderNetwork(this.projectMt));
    }, 500);
  }

  // Where the connection details went when they left the header: wanted once, not in the corner of
  // every screen. Room here for more of the same - bridge status and the like.
  renderInfo() {
    const mqttConfig = (server_config && server_config.mqtt) || {};
    const client = document.querySelector('mqtt-client');
    return el('div', { class: 'fi-infocard' }, [
      this.infoField('Broker', mqttConfig.broker),
      this.infoField('Organization', this.state.organization),
      this.infoField('Status', client && client.state && client.state.status),
    ].filter(Boolean));
  }
  infoField(label, value) {
    if (!value) return null;
    return el('div', { class: 'fi-field' }, [
      el('span', { class: 'fi-field__label', textContent: label }),
      el('span', { class: 'fi-field__value', i8n: false, textContent: String(value) }),
    ]);
  }

  render() {
    const cards = adminCardsFor(this.state.organization);
    if (!cards.length) return null; // The gear should not have been offered at all
    return el('div', { class: 'fi-adminwrap' }, cards.map((c) =>
      this.state.elements[c.section] = el('section', { class: 'fi-card fi-admincard' }, [
        el('button', { class: 'fi-admincard__head', type: 'button', textContent: c.title,
          onclick: () => this.toggle(c.section) }),
      ])));
  }
}
customElements.define('mqtt-projectback', MqttProjectBack);

export { MqttDeviceCard, MqttDeviceGrid, MqttProjectBack, MqttDashboard,
  adminCardsFor, hasCapability, layoutLoad, layoutSave, layoutKey, LAYOUT_VERSION };

/* ===========================================================================
 * The page.
 *
 * A thin shell: the wrapper supplies the organization and project selectors, the broker connection
 * and the data tree; this decides what fills the space below them - the grid of device cards, the
 * administration on the back, or one of the states where there is nothing to show yet (8.1).
 * ======================================================================== */
class MqttDashboard extends HTMLElementExtendedMinimum {
  static get observedAttributes() { return ['organization', 'project', 'mode']; }

  constructor() {
    super();
    this.state.elements = {};
    this.state.mode = 'front';
    this.onProjectChanged = this.onProjectChanged.bind(this);
    this.onOrganizationChanged = this.onOrganizationChanged.bind(this);
    this.onGroupChanged = this.onGroupChanged.bind(this);
    this.onLocationPick = this.onLocationPick.bind(this);
    this.onOrganizationTree = this.onOrganizationTree.bind(this);
    this.onProjectOpen = this.onProjectOpen.bind(this);
    this.onCardOpen = this.onCardOpen.bind(this);
    this.onRuleEdit = this.onRuleEdit.bind(this);
  }
  connectedCallback() {
    // ?card=<nodeId> - where a notification's link lands (NOTIFICATIONS_PLAN.md N-8b)
    this.state.cardToOpen = new URL(window.location.href).searchParams.get('card') || null;
    super.connectedCallback();
    document.addEventListener('frugaliot:cardopen', this.onCardOpen);
    document.addEventListener('frugaliot:ruleedit', this.onRuleEdit);
    // A location arriving changes no topic list, so topicschanged never says the map now has a pin
    document.addEventListener('frugaliot:groupchanged', this.onGroupChanged);
    document.addEventListener('frugaliot:locationpick', this.onLocationPick);
    document.addEventListener('frugaliot:organizationtree', this.onOrganizationTree);
    document.addEventListener('frugaliot:projectopen', this.onProjectOpen);
    document.addEventListener('frugaliot:projectchanged', this.onProjectChanged);
    document.addEventListener('frugaliot:topicschanged', this.onProjectChanged);
    document.addEventListener('frugaliot:organizationchanged', this.onOrganizationChanged);
    // CSS cannot set an attribute, and the language name has to actually leave the DOM rather than
    // be hidden, or the select stays as wide as its longest option
    if (window.matchMedia) {
      this.state.narrow = window.matchMedia('(max-width: 700px)');
      this.onNarrow = () => this.state.elements.language
        && this.state.elements.language.toggleAttribute('compact', this.state.narrow.matches);
      this.state.narrow.addEventListener('change', this.onNarrow);
      this.onNarrow();
    }
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:groupchanged', this.onGroupChanged);
    document.removeEventListener('frugaliot:locationpick', this.onLocationPick);
    document.removeEventListener('frugaliot:organizationtree', this.onOrganizationTree);
    document.removeEventListener('frugaliot:projectopen', this.onProjectOpen);
    document.removeEventListener('frugaliot:cardopen', this.onCardOpen);
    document.removeEventListener('frugaliot:projectchanged', this.onProjectChanged);
    document.removeEventListener('frugaliot:topicschanged', this.onProjectChanged);
    document.removeEventListener('frugaliot:organizationchanged', this.onOrganizationChanged);
    if (this.state.narrow) this.state.narrow.removeEventListener('change', this.onNarrow);
  }
  // A different organization means different capabilities, and the previous project is gone
  onOrganizationChanged(e) {
    this.state.organization = e.detail.organization;
    this.state.projectMt = null;
    this.state.organizationMt = null;  // the new one, if any, follows in organizationtree
    this.state.mode = 'front';
    this.refreshBody();
  }
  onProjectChanged(e) {
    // The organization map's tree makes projects of its own, which are not this page's
    if ((e.type === 'frugaliot:topicschanged') && e.detail && (e.detail.project !== this.state.projectMt)) return;
    const before = [this.state.projectMt, this.state.organization];
    if (e.detail && e.detail.projectMt) this.state.projectMt = e.detail.projectMt;
    if (e.detail && e.detail.organization) this.state.organization = e.detail.organization;
    // topicschanged fires for every node, group and topic that arrives. The back does not show any of
    // them, and rebuilding it closes whichever admin card is open - and with it a flasher that holds a port
    if (this.state.mode === 'back' && before[0] === this.state.projectMt && before[1] === this.state.organization) return;
    this.refreshBody();
  }

  onGroupChanged(e) {
    const groupId = (e.detail && e.detail.groupId) || '';
    if ((groupId === 'frugal_iot') || groupId.startsWith('gps')) this.refreshMap();
  }
  onOrganizationTree(e) {
    this.state.organizationMt = e.detail && e.detail.organizationMt;
    this.refreshMap();
  }
  // From a pin on the organization map: that project's page, with the device's card open (M-16)
  onProjectOpen(e) {
    const wrapper = this.state.elements.wrapper;
    if (!wrapper || !e.detail) return;
    wrapper.setProject(e.detail.project);
    // A project whose devices have not arrived shows no grid yet, so nothing would hear cardopen
    if (this.querySelector('mqtt-devicegrid')) {
      document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId: e.detail.nodeId } }));
    } else if (this.projectMt) {
      const layout = layoutLoad(this.projectMt);
      if (layoutOpen(layout, e.detail.nodeId)) layoutSave(this.projectMt, layout);
    }
  }
  // From the project's back - a device in the Network card, or in a notification - where there is
  // no grid to hear it: turn to the front, whose grid then opens the card
  onCardOpen(e) {
    if ((this.state.mode !== 'back') || !e.detail || !this.projectMt) return;
    this.state.mode = 'front';
    this.refreshBody();
    document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId: e.detail.nodeId } }));
  }
  // From a device's back, where there is no project back to hear it: turn over, and ask again
  onRuleEdit(e) {
    if ((this.state.mode === 'back') || !e.detail || !this.projectMt) return;
    this.state.mode = 'back';
    this.refreshBody();
    document.dispatchEvent(new CustomEvent('frugaliot:ruleedit', { detail: e.detail }));
  }
  // ?card= waits for its device: until the grid has its card, each refresh asks again, and the grid
  // remembers it open meanwhile
  openCardFromUrl() {
    const nodeId = this.state.cardToOpen;
    const grid = nodeId && this.querySelector('mqtt-devicegrid');
    if (!grid) return;
    document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId } }));
    if (grid.state.cards.has(nodeId)) this.state.cardToOpen = null;
  }

  // From a card's 📍, and back to that card when it is done
  onLocationPick(e) {
    const map = this.state.elements.map;
    const nodeMt = this.projectMt && e.detail && this.projectMt.nodes[e.detail.nodeId];
    if (!map || !nodeMt) return;
    map.pick(nodeMt, () => {
      this.refreshMap();
      document.dispatchEvent(new CustomEvent('frugaliot:cardopen', { detail: { nodeId: nodeMt.nodeId } }));
    });
    this.refreshMap();
    if (map.scrollIntoView) map.scrollIntoView({ behavior: 'smooth', block: 'start' }); // jsdom has none
  }

  get projectMt() { return this.state.projectMt; }
  get canAdminister() { return adminCardsFor(this.state.organization).length > 0; }

  // Rendered once: the wrapper below owns the broker connection, and rebuilding it would drop it
  render0() {
    return [
      el('header', { class: 'fi-header' }, [
        // Back to the project's main site, using the icon its own header uses
        el('a', { class: 'fi-brand', href: '/', title: 'Frugal IoT project' }, [
          el('img', { src: '/images/icon-192x192.png', alt: 'Frugal IoT', i8n: false }),
          el('span', { class: 'fi-header__title', textContent: 'Frugal IoT', i8n: false }),
        ]),
        // Supplies the organization and project selectors, the connection status, and the data tree
        this.state.elements.wrapper = el('mqtt-wrapper', {
          clientdisplay: 'status',   // which broker, and as whom, live on the Info card
          organization: this.getAttribute('organization') || undefined,
          project: this.getAttribute('project') || undefined,
        }),
        this.state.elements.language = el('language-picker'),
        this.state.elements.mapButton = el('span', { class: 'fi-header__map' }),
        this.state.elements.gear = el('span', { class: 'fi-header__gear' }),
        // There was no way to log out at all before. It matters more now that a permissions change
        // ends the session, so people come back to the login page and need to be able to get there.
        el('a', { class: 'fi-btn fi-header__logout', href: '/logout', title: 'Log out', textContent: '⏻' }),
        // Forces the organization and project selectors onto a second row when the header is
        // narrow - see .fi-header__break. Nothing to look at, so it is hidden from assistive tech.
        el('span', { class: 'fi-header__break', 'aria-hidden': 'true' }),
      ]),
      // Outside the body, which is rebuilt as devices arrive - that would throw the map away each time
      this.state.elements.map = el('mqtt-map', { hidden: true }),
      this.state.elements.body = el('div', { class: 'fi-body' }, [this.renderBody()]),
      // Where a graph lands when someone taps the icon on a reading. MqttGraph looks for this id and
      // falls back to the end of the document, which on this page would be below everything.
      // Comparing across devices is the point of a graph, so it is one shared panel, not per card.
      el('div', { id: 'graph-container', class: 'fi-graphs' }),
    ];
  }

  refreshBody() {
    const e = this.state.elements;
    if (!e.body) return;
    e.body.replaceChildren(this.renderBody());
    // The gear only appears if turning the project over would show something (D-29)
    e.gear.replaceChildren(...(this.canAdminister ? [el('button', {
      class: 'fi-btn', title: 'Settings',
      textContent: (this.state.mode === 'back') ? '✕' : '⚙',
      onclick: () => { this.state.mode = (this.state.mode === 'back') ? 'front' : 'back'; this.refreshBody(); },
    })] : []));
    this.refreshMap();
    this.openCardFromUrl();
  }

  // The map belongs to the front, and is offered only once there is something to put on it. Picking
  // the first location of all is something too: the map then has Cancel, so it is never stranded.
  refreshMap() {
    const e = this.state.elements;
    if (!e.map) return;
    // The organization's map until a project is chosen (MAPPING_PLAN.md M-17)
    const treeMt = this.projectMt || this.state.organizationMt || null;
    e.map.setProject(treeMt);
    const offered = (this.state.mode !== 'back') && treeMt
      && ((treeMt.locatedNodes.length > 0) || e.map.isPicking);
    // Shown with its button or not at all: a map remembered open, with nothing on it yet, has no way to close
    e.map.style.display = offered ? '' : 'none';
    if (!!e.mapButton.firstChild === !!offered) return;
    e.mapButton.replaceChildren(...(offered ? [el('button', {
      class: 'fi-btn', title: 'Map', textContent: '🗺', onclick: () => e.map.toggle(),
    })] : []));
  }

  renderBody() {
    if (this.state.mode === 'back') {
      const back = el('mqtt-projectback', { organization: this.state.organization, project: this.projectMt && this.projectMt.project });
      back.mt = this.projectMt; // For the Network card's tree
      return back;
    }
    if (!this.projectMt) {
      return this.emptyState('Choose a project to see its devices');
    }
    if (!Object.keys(this.projectMt.nodes).length) {
      return this.emptyState('Waiting for devices');
    }
    const grid = el('mqtt-devicegrid', {});
    grid.mt = this.projectMt;
    return grid;
  }
  emptyState(text) {
    return el('div', { class: 'fi-empty' }, [el('p', { textContent: text })]);
  }
}
customElements.define('mqtt-dashboard', MqttDashboard);
