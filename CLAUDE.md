# Frugal IoT Client

JavaScript/Web Components MQTT client for the Frugal IoT project. Connects to an MQTT broker, auto-discovers nodes via discovery messages, and renders live sensor data using custom HTML elements.

## Modules

The client was one file; it is now split. `core.js` imports none of the others — that is what keeps
it loadable on its own, and it is maintained by reaching the display elements **by tag name**
(`el('mqtt-bar', …)`), never by importing their classes.

| File | Imports | Holds |
|---|---|---|
| `core.js` | none | MQTT plumbing, the `MqttTopic*` data tree, i18n and `el`, `server_config`, `MqttClient`, `MqttWrapper` |
| `widgets.js` | core | `mqtt-bar`, `mqtt-text`, `mqtt-toggle`, `mqtt-gauge`, `mqtt-slider`, `mqtt-color`, `mqtt-choosetopic` — all shadow DOM |
| `graph.js` | core, widgets, readings | `mqtt-graph`, `mqtt-graphdataset` — pulls Chart.js; also what `graphpage.js` shares with it: gaps, colours, the time axis, the y-axis toggle |
| `cards.js` | core, map, notifications | the card UI: `mqtt-devicecard`, `mqtt-devicegrid`, `mqtt-projectback`, `mqtt-dashboard`, the layout store |
| `notifications.js` | core | `mqtt-noderules` (a device's back), `mqtt-projectrules` (the project's Notifications card) and `mqtt-ruleeditor` (every rule, on that card), push in this browser, `/api/notifications` - see the server's `docs/NOTIFICATIONS_PLAN.md` |
| `flash.js` | core | `mqtt-flash` — pulls esptool-js |
| `map.js` | core | `mqtt-map` — the project's devices as pins; loads Leaflet as classic scripts on first open |
| `nodeconfig.js` | none | the serial config protocol and the batch profile — no DOM, used by `flash.js` |
| `admin.js` | core | `mqtt-admin` — one admin section, rendered per card by `cards.js` |
| `login.js` | core | `mqtt-login` — sign in, register, forgot/reset password; light DOM |
| `readings.js` | core | what `graphpage.js` and `mappage.js` share: the page's URL, the `/api/data` request, SenML into series, a field's schema |
| `graphpage.js` | core, graph, readings | `fi-graph-page` — one chart of `/api/data`, everything from the URL (the server's MCP `graph_link`); no MQTT; light DOM |
| `mappage.js` | core, map, readings | `fi-map-page` — `/api/data` as pins at `/api/locations`, coloured by value, a slider through the buckets (the server's MCP `map_link`); no MQTT; light DOM |

Every page loads the modules it needs; there is no file that loads everything.

| Page | Loads |
|---|---|
| `index.html` | `dashboard.js` — the card UI |
| `login.html` | `login.js`, which imports only `core.js` — that is why `mqtt-login` is not in `admin.js` |
| `graph.html` | `graphpage.js`. Session-gated by the server like `index.html`, so never in the service worker's `urlsToCache` |
| `map.html` | `mappage.js`. Session-gated the same way |
| `index-embedded.html`, `dashboard_example.html` | `core.js` + `widgets.js` + `graph.js` |

Retired with the pre-cards UI: `index-old.html`, `index-project.html`, `nodeview.js` and
`webcomponents.js` (the shim that loaded everything), `mqtt-admin`'s tab strip, and the wrapper's
`headless` attribute — the data tree is all it builds now. `mqtt-admin` renders one section, chosen
by its `section` attribute; the cards on a project's back make one per card.

Dashboards (e.g. `dashboard_example.html`) are thin HTML pages importing selectively.

## Design documents

`docs/CARDS_UX.md` is the design for the card UI — every decision is numbered (D-n) with its
reasoning, deferred work is L-n, and it is the place to argue with a choice rather than re-deciding
it in code. `docs/CARDS_PLAN.md` is how it was built, including the bugs found on the way.
`docs/FLASH_PLAN.md` and `docs/HEADLESS_PLAN.md` cover their own areas; `docs/CONFIG_PLAN.md` covers configuring
a node over USB (a profile applied to each board, serial transport into the node's existing `set/` path). `docs/LANGUAGES_PLAN.md`
covers the per-language files and how a page chooses one. `docs/MAPPING_PLAN.md` covers device locations and the map. `docs/GRAPH_PLAN.md` covers both charts: the y range, gaps, the x axis and ranges beyond a day. Comments throughout the code cite
these by bare filename (`see CARDS_UX.md 4.7`); they all live in `docs/`.

## Code style

- **Indentation**: 2 spaces throughout.
- **Async style**: `async`/`await` is fine, and preferred for new code. Existing callback code (including the `async` library's `waterfall`/`parallel`) does not need converting. Avoid bare `.then()` chains; use `await`.
- **Comments**: explain WHY, not WHAT. One short line is enough; do not restate what the code clearly shows. No multi-line docstrings.
  - Good: `// topicSetPath throws when this.node is null — guard before calling`
  - Bad: `// Check if topic starts with the set path`
- **A comment says what is true now, not what used to break.** When fixing a bug, state the
  constraint that still holds; the diagnosis — what it threw, where, why one deployment differed —
  belongs in the pull request or the chat, not in the source, where it buries the one line that
  still matters.
- **No trailing summaries** — do not add a comment block or prose after a method explaining what it does.
- **Getters**: prefer `get foo()` over plain property access whenever a value is derived or retrieved by traversing connected objects (e.g. `this.node.project`, `this.parentElement`, `this.mt.node.groups[this.group]`). Getters make the dependency chain explicit and let callers read `thing.project` naturally.
- **Dashboard functionality**: prefer adding reusable behaviour to the shared modules over implementing it inside a custom dashboard file. If a dashboard needs to traverse the topic tree, compute a list, or fire an event, that logic belongs on the relevant class as a getter or method.
- **A view must not walk the tree.** The cards read `nodeMt.frontRows`, `.summaryChips`, `.status`,
  `mt.formatted` — resolved values, computed once on the data tree and testable with no DOM. A card
  that starts iterating groups and topics has had logic put in the wrong place.
- **One gate, asked once.** `mt.canWrite` is checked in `renderMaybeWired` — the single point where
  every widget decides between an input and a display — so a control cannot end up editable on one
  screen and read-only on another. Resist per-widget permission checks.

---

## Naming conventions

### Topic path segments

```
org / project / nodeId / group / leaf                         read
org / project / nodeId / set / group / leaf                   write
org / project / nodeId / set / group / leaf / wired           wiring
org / project / nodeId / set / group / leaf / parameter       parameter (e.g. max, min)
```

Concrete examples:
```
dev/myproject/node42/sht/temperature
dev/myproject/node42/set/sht/temperature
dev/myproject/node42/set/sht/temperature/wired
dev/myproject/node42/set/sht/temperature/max
```

| Term | Meaning | Example |
|---|---|---|
| `path` / `topicPath` | Full path from root | `dev/myproject/node42/sht/temperature` |
| `twig` | From group onward; strips org/project/node prefix and `set/` | `sht/temperature` |
| `leaf` | Last segment only | `temperature` |
| `parameter` | Sub-path under the set path | `max`, `min`, `wired` |

Helper functions: `topicTwig(path)` → twig, `topicLeaf(path)` → leaf, `twigAttribute(path)` → `sht_temperature`, `leafAttribute(path)` → `temperature_max` (slashes replaced with underscores for DOM attributes).

### Variable suffixes

| Suffix | Points to | Example |
|---|---|---|
| `Mt` | An `MqttTopic` instance | `sensorMt`, `nodeMt`, `groupMt`, `projectMt` |
| `Twig` | A string starting at group/leaf | `sht/temperature` |
| `Leaf` | A string holding just the final segment | `temperature` |
| `Path` | A full MQTT path string | `dev/myproject/node42/sht/temperature` |
| `El` | A DOM element | `barEl`, `groupEl` |

### Object properties on `MqttTopic`

- `mt.twig` — stored twig string (e.g. `sht/temperature`)
- `mt.leaf` — getter, last segment of twig
- `mt.topicPath` — getter, full path including node prefix
- `mt.topicSetPath` — getter, write path (`…/set/…`); **throws when `this.nodeMt` is null** — only call on topics that are part of the node hierarchy. Project-level topics have no node and must not reach this getter. Topics built by `standaloneTopic()` do have a `nodeMt` (a stub), so an embedded widget's set path resolves.
- `mt.element` — back-reference to the DOM element currently bound to this topic (usually null — a card's widgets deliberately do not take it; see The card UI)
- `el.mt` — forward-reference from a DOM element to its `MqttTopic`

---

## Architecture

### Global state (module-level)

| Variable | Purpose |
|---|---|
| `mqtt_client` | The live MQTT connection (mqtt.js) |
| `mqtt_subscriptions` | `[{topic, cb}]` — all active subscriptions |
| `server_config` | Config JSON fetched from `/config.json` at startup |
| `graph` | The default `MqttGraph` created on first graphing action |
| `language` | The page's one language code, e.g. `fr` — fixed from `?lang=` when `core.js` loads |

### Class hierarchy

The wrapper builds only the data tree. Elements are created by whatever page displays it — the cards,
a dashboard, an embedded widget — and bound to topics in that tree.

**Data-tree** (plain JS, no HTMLElement, all in `core.js`). This is where derived values live, and
it works with no DOM at all — which is what lets the cards be tested without a
browser.
```
MqttTopic            leaf data node — history, metadata, subscribe/publish, formatted, canWrite
  MqttTopicGroup     one module on a node — summaryText/summaryShort roll up here, not on the element
    MqttTopicGroupRelay / …Ota / …ControlHysteresis   only where a reading list is the wrong shape
  MqttTopicProject   discovery; nodes
  MqttTopicNode      status, deviceConfig, frontRows, summaryChips — what a card reads
MqttTopicOrganization  the organization page's map: every project's locations, and nothing else
MqttNodeStandalone   stub nodeMt from standaloneTopic(), for an embedded widget with no tree
```

**UI elements** (extend HTMLElementExtended):
```
HTMLElementExtended          (from html-element-extended)
  MqttElement                attributeChangedCallback, typeOfAttribute
    MqttReceiver             topicValueSet, valueSet, parameterSet, render helpers
      MqttTransmitter        publish, valueGet
        MqttText             text/number input
        MqttColor            color picker input
        MqttToggle           boolean checkbox
        MqttSlider           drag slider
      MqttBar                progress bar display
      MqttGauge              dial-gauge display
    MqttChooseTopic          dropdown to wire one topic to another
    MqttGraph                Chart.js wrapper (time-series graph)
    MqttGraphDataset         one dataset/line within a MqttGraph
  MqttClient                 MQTT connection UI element
  MqttWrapper                top-level entry point; fetches config, builds the data tree
  MqttAdmin                  one admin section, chosen by its `section` attribute
  MqttFlash                  flash and configure a board over USB
  LanguagePicker             language selector
HTMLElementExtendedMinimum   (light DOM - no shadow root, so frugaliot.css reaches inside)
  MqttLogin                  sign in / register / forgot / reset, one card and four modes
  MqttDeviceCard, MqttDeviceGrid, MqttProjectBack, MqttDashboard   the card UI
```

### Adding a new display element

1. Create a class extending `MqttReceiver` (read-only) or `MqttTransmitter` (read/write).
2. Override `valueSet(val)` to update the DOM in-place (set `elements.*` refs in `render()`); return `false` to skip full re-render.
3. Override `render()` to return the initial shadow-DOM tree using the local `el()` helper.
4. Register with `customElements.define('mqtt-<name>', MyClass)`.
5. Add a `case '<display-name>':` in `MqttTopic.createElement()`.

### Adding a new group summary

Usually nothing to do: `MqttTopicGroup.summaryText()` already returns the module's own readings,
formatted by the schema and capped at two, which suits 26 of the 33 modules. Write a subclass only
when a list of readings is the wrong shape — `relay` wants its name beside a tick, `ota` shows a key,
a control shows a rule. Then:

1. Extend `MqttTopicGroup` in **`core.js`** (not the element — a card has no elements to ask).
2. Implement `summaryText()`, and `summaryShort()` too if the chip form differs from the row form.
3. Add it to `topicGroupClasses`, keyed by module id.

### The card UI

- `mqtt-devicecard`, `mqtt-devicegrid` and `mqtt-login` are **light DOM**
  (`HTMLElementExtendedMinimum`), so `frugaliot.css` reaches them directly. That needs html-element-extended ≥ 0.1.7 (`renderRoot`).
- A light-DOM element has no `<slot>`, and `renderAndReplace` **clears its own children** — so the
  grid renders once with `render0()` and mutates in place, and a card builds every child itself.
- Widgets in a card are pre-bound (`el.mt = mt`) but deliberately **not** registered as `mt.element`:
  only one element may hold that, and binding would have a card competing with a graph or a second
  card for the same topic. The card pushes values into its own children instead.
- Which readings a device shows comes from `config.d/schema/devices.yaml`, keyed by OTA key and
  matched by prefix. `nodeMt.deviceConfig` resolves it.

---

## The data tree has no elements of its own

`mqtt-wrapper` builds the data tree and no DOM for it — there is no `headless` attribute any more,
because that is the only mode. Pages subscribe to document events and create elements on demand; the
cards render from the tree. So **`this.element` is usually null**, and anything that only works with
it set is broken for the primary UI.

Key points for the `MqttTopic.message_received` path taken when `this.element` is null:
- Must set `this.state.value` so that getters like `usableName` and `wiredTopic` work without a DOM element.
- Must call `setWired` when a `wired` parameter arrives.
- Must fire `frugaliot:groupchanged` to notify dashboards of state changes.

---

## Dashboard patterns

### Prefer getters on `MqttTopic` over dashboard logic

When a dashboard needs derived data (usable name, min/max, wired source), add a `get` on `MqttTopic` rather than computing it in the dashboard. Dashboards should just read `mt.someGetter`.

### Binding elements to data-tree topics

Always pre-bind before `appendChild`, otherwise `connectedCallback` calls `createTopic()` and fabricates a wrong-path subscription:

```javascript
const barEl = el('mqtt-bar', { topic: sensorMt.topicPath, ... });
barEl.mt = sensorMt;       // prevents createTopic() from running
sensorMt.element = barEl;  // routes wildcard subscription messages to this element
barContainer.appendChild(barEl);
```

Clear back-references when rebuilding so stale elements don't receive messages:

```javascript
if (prevBarMt) prevBarMt.element = null;
prevBarMt = sensorMt;
```

### Embedded widgets (no wrapper)

`index-embedded.html` puts an `mqtt-bar`/`mqtt-toggle`/`mqtt-graphdataset` on a page with nothing
else — no `mqtt-wrapper`, no discovery tree, no `/config.json`. `standaloneTopic(path, o)` in
`core.js` builds the one topic such a widget needs, giving it a stub `nodeMt` so `topicPath`,
`topicSetPath` and `groupMt` all resolve. It also sets `mt.standalone`, which is what makes
`canWrite` true: there is no permission list to consult, and the broker enforces the credentials on
the `mqtt-client` element instead. `test/embedded.test.js` guards this — it has broken twice
unnoticed.

Graph history has no `server_config.logger.url` to read on such a page, so `loggerUrl()` falls back
to `/data` on the server the modules were loaded from. `/data` needs a login, so a page on another
site gets dotted "no data" gaps instead of history.

### Looking up topics

Use `wrapper.projectMt.findTopic(fullPath)` — never fabricate a new `MqttTopic` with partial paths:

```javascript
const mt = document.querySelector('mqtt-wrapper')?.projectMt?.findTopic(this.state.topic);
```

### Events

| Event | Fired by | Carries | Typical use |
|---|---|---|---|
| `frugaliot:controlgroup` | `MqttTopicNode.addGroupFromTemplate` | `{ nodeMt, groupId, topics }` | populate node/group dropdowns |
| `frugaliot:groupchanged` | `MqttTopic.message_received`, `MqttTopic.publish` (pending changed), `MqttReceiver.topicValueSet` | `{ nodeMt, groupId, groupMt, changed }` | re-run `wireUpDashboard` on wired/on state changes |
| `frugaliot:topicschanged` | `MqttTopicProject.addNode`, `MqttTopicNode.topicValueSet` | `{ project }` | retry wiring, and add a card, after late-arriving nodes |
| `frugaliot:projectchanged` | `MqttWrapper.addProject` | `{ projectMt, organization, project }` | a project now exists — `topicschanged` is too late, it needs a node |
| `frugaliot:organizationchanged` | `MqttWrapper.onOrganization` | `{ organization }` | capabilities are per organization, so this precedes any project |
| `frugaliot:cardmove` / `cardmoveover` | `mqtt-devicecard` | `{ nodeId, delta }` / `{ nodeId, targetNodeId }` | the card asks to be moved; the grid decides what that means |
| `frugaliot:cardmode` | `mqtt-devicecard` | `{ nodeId, mode }` | so the grid can remember what was open |
| `frugaliot:cardopen` | `mqtt-map` (a pin's popup), `mqtt-dashboard` (a pick ending, Open project, `?card=`), the Network card, `mqtt-projectrules` | `{ nodeId }` | the grid opens that card on its front and scrolls to it; from the project's back, `mqtt-dashboard` turns to the front first |
| `frugaliot:notificationschanged` | `MqttTopicProject.setNotifications` | `{ projectMt }` | the rules lists and each card's 🔔 redraw; fetched with the project, after an edit, when a push arrives, and on ⟳ - never polled |
| `frugaliot:organizationtree` | `MqttWrapper` | `{ organizationMt }`, null when dropped | the organization page's map; only for READ on the whole organization |
| `frugaliot:projectopen` | `mqtt-map` (a pin's popup, organization level) | `{ project, nodeId }` | `mqtt-dashboard` switches to that project, with the card open |
| `frugaliot:cardclick` | `mqtt-devicecard` (any click on it) | `{ nodeId }` | the map pans to that device's pin, keeping its zoom |
| `frugaliot:highlight` | `mqtt-devicecard` (mouse over, focus), `mqtt-map` (a pin hovered) | `{ nodeId }`, null to clear | the map rings that pin, the grid rings that card |
| `frugaliot:locationpick` | `mqtt-devicecard` (the 📍 on its back) | `{ nodeId }` | `mqtt-dashboard` puts the project map into pick mode for that device |
| `frugaliot:ruleedit` | `mqtt-noderules` (✎ on a compound rule, Advanced) | `{ rule }` | `mqtt-dashboard` turns to the back; `mqtt-projectback` opens Notifications and its editor on that rule |
| `frugaliot:flashfile` | `mqtt-admin` (OTA section) | `{ org, path }` | the ⚡ beside an OTA file: `mqtt-projectback` opens the Flash card and passes it on |

---

## Traps

Each of these cost real time. They are not obvious from reading the code.

- **A page stylesheet cannot reach inside a shadow root.** `frugaliot.css` is loaded *into* each
  shadow root as well as onto the page, so `.mqtt-text input` works from within but
  `.fi-when input` (a light-DOM ancestor) never matches. **Custom properties are the only thing that
  crosses the boundary** — set `--fi-…` outside, read it in a rule that lives inside.
- **`el()` assigns only `onclick`, `onchange` and `onsubmit`** (plus `textContent`, `style`,
  `innerHTML`, `action`) as properties. **Any other function is silently put in `el.state`** and
  never wired up: `el({onpointerdown: fn})` does nothing at all. Use `addEventListener`.
- **`@media (max-width: 1001px)` in `frugaliot.css`** inflates fonts and icons for the node/group UI,
  which is now retired — so these rules have no page they were drawn for. The card page opts out by
  setting `--fi-chrome-font: 1rem`, which the rules read. They still reach the login page and the
  embedded examples, so removing them is a visual change to those and wants looking at on a phone.
- **`:host-context(details[open]) div { display: block }`** near the top of `frugaliot.css` has
  specificity (0,2,2) and overrides most rules for any div in a shadow root inside an open
  `<details>` — such as a widget in the ADVANCED section of a card's back.
- **A card's own gestures eat keystrokes and drags meant for a widget inside it.** `mqtt-devicecard`
  listens for `keydown` (space picks it up) and `pointerdown` (drag to reorder) on itself, so a text
  field on the back had every space `preventDefault`ed and a mouse selection of its text lifted the
  card. Both handlers now bail on `isEditableTarget(e)` from `core.js`, which reads
  `composedPath()[0]` — the target a card sees has been retargeted to the widget host, so
  `e.target.tagName` is `MQTT-TEXT`, never `INPUT`.
- **Assets resolve against the module, not the document**: `CssUrl` and `ImagesUrl` use
  `import.meta.url`, or a page in a subdirectory 404s every stylesheet and icon.
- **A node reports in a burst**, publishing its whole topic set at once, so gaps between messages
  are milliseconds. `MqttTopicNode.noteMessage` ignores anything closer than `REPORT_BURST_MS` when
  learning the reporting interval — without that the interval collapses and every device reads as
  offline seconds after reporting. Status is also floored by `MIN_REPORT_INTERVAL_MS`.
- **A device going quiet sends nothing**, so nothing prompts a re-render. `status` is derived rather
  than timed, but a card still needs a slow interval to re-read it, or it shows whatever it showed
  when the last message arrived.
- **Timestamps go through `nowMs()`**, never `Date.now()`, or a replayed history collapses onto one
  instant and a graph has nothing to draw. `setClock()` is how tests decide what "now" is,
  and `setMqttClient()` is how they see what a page publishes.
- **Caching will lie to you.** `/node_modules` and the client directory are served
  `immutable, max-age=86400`, *and* `frugal-iot-server/public/service-worker.js` caches the libraries
  cache-first at scope `/`. A stale library shows up as a null `append` inside `renderAndReplace`.
  Devtools "disable cache" does not stop a service worker: unregister it.
- **Schema is mastered in `frugal-iot-server/config.d/schema/`.** Edit there, then
  `scripts/copy-schema-to-examples.zsh`; `scripts/check-schema.js` verifies. Never edit a copy.

---

## Testing

`npm test` runs `node --test` over `test/*.test.js` — no browser, no broker. `test/setup.js` supplies
a jsdom DOM, an in-memory `localStorage`, and a resolve hook for the client's `/node_modules/…`
imports.

Messages are injected with `mqtt_deliver`, the same call the real client makes for every message, so
scenarios in `test/mock.js` drive the whole tree with nothing mocked below it. **`test/mock.html`
(served at `/dashboard/test/mock.html`) replays those scenarios in a browser** — pick one, switch
between the card UI and the data tree, and see the messages that produced it.

Two lessons worth keeping:

- **Calling a handler directly does not test that it is wired.** `card.onPointerDown(...)` passed
  against code that was never connected to the DOM. Dispatch real events.
- **Shadow content is not in `textContent` and not reachable by `card.querySelector`.** A test
  asserting `querySelector('mqtt-choosetopic')` is null passes whether or not the chooser exists.

Snapshots in `test/snapshots/card-*.txt` record the rendered cards for each scenario and mode, so a
change to what a card shows cannot pass unnoticed; regenerate deliberately with `npm run test:update`
and read the diff.

---

## Internationalisation

Each language is a file, `languages/<code>.yaml`, and a page loads only its own (see `LANGUAGES_PLAN.md`).
A key is its own English text, so English loads nothing; `languages/en.yaml` is the catalogue of every key
and is never fetched. `languageIndex` in `core.js` lists the languages the picker offers.

- The language is fixed when `core.js` loads — a top-level `await` fetches its file before any module
  importing `core.js` renders. Changing it reloads the page with a new `?lang=`. There is no `lang`
  attribute on any element.
- A key must be English text, not a code: a status or a validation problem maps its code to English where
  it is displayed (`STATUS_TEXT` in `cards.js`), so English needs no file.
- `test/languages.test.js` fails if any language lacks a key in `en.yaml`, or has one it lacks.

Dashboard-specific strings are added via `addVocabulary(yamlString)` in the dashboard's `<script>`, with a
section for every supported language. An EN section is unnecessary.

### How a string gets translated

There are four ways a piece of UI text is translated. If a string doesn't go through one of these, it silently stays in English regardless of the selected language:

1. **Direct call to `getString(tag)`** — looks the string up in the page's language; a phrase it does not find is translated word by word, and a word it does not find is shown as itself — which is English. Used for names built dynamically (e.g. a graph's scale/axis name at `text: getString(this.name...)`).
2. **Via `el(tag, attributes, children)`** — `el()` auto-translates certain *attributes* on certain *tags*, per the `i8ntags` table (currently `textContent` on `a`, `label`, `button`, `span`, `option`, `p`, `h1`–`h5`, `th`, `td`; `title` on `a`, `button`, `span`, `th`, `td`, `input`, `section`; `placeholder` on `input`; and `alt` on `img`). Pass a key there, not `getString(key)` — `el()` would look the translation up again and miss. Add a tag/attribute pair to `i8ntags` when a new kind of element needs translated text. A value that is exactly a key always translates. Otherwise excluded even on a listed tag: values containing `:` or `/` (these are usually paths or key:value pairs, not prose), and values not starting with a letter (emoji/symbol-only content) — which keeps them out of the word-by-word fallback. Pass `i8n: false` on an element you know is untranslatable (a proper name, an id, dynamic per-row data).
3. **Via a graph's scale name** — same as (1), a direct `getString()` call when building the Chart.js scale config.
4. **Via `getStringWith(tag, value)`** — prose with a name in it. The table entry holds a `%s` and the value is substituted after the lookup: `getStringWith("Forget %s?", nodeId)`. Concatenating a translated fragment with the name instead pins the word order to English, which is wrong in HI. The `window.confirm` dialogs in `admin.js` are built this way.

**Prose with a colon or a leading symbol still translates through `el()`**, as long as the whole string is a key. Call `getString()` yourself, with `i8n: false`, only when the text is built from parts — `getStringWith`, or a `+ ` put in front of a label — since the result is no longer a key.

**Only the attributes in `i8ntags` are translated — never a literal string passed as a DOM `children` argument.** `el('p', {}, ["Some text"])` bypasses the mechanism entirely because the filter inspects `attributes`, not `children`. Always write `el('p', {textContent: "Some text"})` instead. This applies to `p`, `h1`–`h5`, `span`, and any other tag in `i8ntags`.

When adding a new UI string: add it to `languages/en.yaml` mapped to itself, and translate it into every other `languages/*.yaml` in the same change — a machine translation is fine.

---

## Key helpers

- `el(tag, attributes, children)` — local wrapper around `EL` that applies i18n translation to label/button/span text. Pass `i8n: false` in attributes to suppress translation for names/IDs.
- `getString(tag)` — look up a string in the current language(s); falls back to English.
- `getStringWith(tag, value)` — as `getString`, then substitutes `value` for `%s` in the result, so a translation chooses where the name falls in the sentence.
- `mqtt_subscribe(topic, cb)` — registers a subscription; replays on reconnect.
- `GET(url, opts, cb)` — from `html-element-extended`; callback-style HTTP GET returning parsed JSON.
- `XXX(args)` — debug log with a breakpoint hook; use for unexpected states. Leave calls in place.
- `XXY(args)` — debug log for known-legacy paths; returns `false` so it can be used in `&&` guards. Don't add new calls.

---

## Dependencies

| Package | Role |
|---|---|
| `html-element-extended` | Base class `HTMLElementExtended`, `EL`, `GET`, `toBool` |
| `mqtt` | MQTT over WebSocket |
| `js-yaml` | Parse YAML in discovery messages and i18n config |
| `async` | Callback-style async utilities (preferred over Promises) |
| `csv-parse` | Parse historical CSV data from the logger |
| `chart.js` | Time-series graphs |
| `luxon` | Date/time for Chart.js (adapter inlined in `core.js`) |
| `dial-gauge` | Gauge web component |
| `esptool-js` | Flashing over Web Serial, from `flash.js` (see `FLASH_PLAN.md`) |
| `leaflet`, `leaflet.markercluster` | The map, from `map.js` (see `MAPPING_PLAN.md`) — classic scripts, not in any import map |

---

## Running locally

The card UI is `index.html`, served at `/dashboard/`. `frugal-iot-server` must be running: it serves
`/config.json`, `/node_modules`, the OTA files and the login flow, so the client cannot be opened as
a file.

```bash
npm install
# run frugal-iot-server pointing htmldir at this directory
node ../frugal-iot-server/frugal-iot-server.js
# open https://localhost:8080
```

## Debugging tips

- Sprinkle `XXX("label")` calls and set a breakpoint inside `XXX` to trace execution.
- `XXY` is for legacy twigs that should eventually disappear — don't add new `XXY` calls.
- `this.state.elements` holds named refs to live DOM nodes updated without full re-render.
- `server_config` (fetched from `/config.json`) drives schema, modules, topics, and org/project/node hierarchy.
