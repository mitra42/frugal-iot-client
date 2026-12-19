/*
 * Frugal IoT client - the admin sections: OTA, permissions, projects, nodes and the API tools.
 *
 * One <mqtt-admin section="..."> renders one of them, and cards.js makes one per card on a
 * project's back. The login page is in login.js, so that it does not have to load this.
 */

import {EL, GET, HTMLElementExtended} from '/node_modules/html-element-extended/htmlelementextended.js';
import mqtt from '/node_modules/mqtt/dist/mqtt.esm.js'; // https://www.npmjs.com/package/mqtt
import { CssUrl, DELETE, POST, XXX, brokerHost, configSet, el, getString, getStringWith, hasCapability, hasOrganizationCapability, mqttTempConnect, mqtt_subscribe, mqtt_unsubscribe, retainedPattern, language, mqtt_client, redirectToLogin, server_config } from './core.js';


// How to connect assistants other than Claude Code - one place, kept up to date by their users
const AI_WIKI_PAGE = 'https://github.com/mitra42/frugal-iot/wiki/Using-AI-with-Frugal-IoT';

// The OTA upload is multipart, which POST() (JSON) cannot carry. Callback-style, like the rest.
// The server answers every outcome with a redirect carrying ?message=, so the final URL is the reply.
function postFormData(url, formData, cb) {
  fetch(url, {method: 'POST', body: formData})
    .then((res) => {
      if (res.body) res.body.cancel(); // the redirect lands on a page we have no use for
      const message = new URL(res.url, window.location.href).searchParams.get('message');
      // No message means this was not the redirect we expect - a 401 back to login, say - so do not
      // report a success the server did not claim
      cb(null, message || (res.ok ? "Upload finished - check the list below" : `Upload failed (${res.status})`));
    })
    .catch((err) => cb(err));
}

// ---------- USB flashing over WebSerial ----------
// The .bin files the OTA tab handles are application images. An ESP32 also needs a bootloader,
// partition table and otadata, which are app-independent and kept in base/ - see FLASH_PLAN.md.
class MqttAdmin extends HTMLElementExtended { // TODO-89 may depend on organization
  constructor(props) {
    super(props);
    this.state = {register: false, ota_files: [], people_list: [], projects_list: [], platforms_list: [], farms_list: [], farm_nodes_list: [],
      selected_platform_id: null, selected_farm_id: null, selected_farm_node: null, device_schema: null, selected_action: null,
      // Which section this card is, and whether its data has been fetched for the current
      // organization - the sections that need a server round trip only make it once. The section is
      // set from the attribute (see changeAttribute); 'Dashboard' is the do-nothing default.
      activeSectionTitle: 'Dashboard', sectionsNeedingLoad: new Set()};
    this.state.elements = {};
  }
  static get observedAttributes() { return ['register','message','url','org','section']; }
  static get boolAttributes() { return ['register']; }

  message(msg, i8n=true) {
    const i8nmsg = i8n ? getString(msg) : msg;
    console.error(i8nmsg);
    this.state.message = i8nmsg;
    if (this.state.elements.message) {
      this.state.elements.message.textContent = i8nmsg;
    }
    //this.append(el('div', {class: 'message', textContent: msg}));
  }
  // Only organizations server_config holds: a permission row can name one this server does not
  // serve, and no card could act on it. Keyed by id so an organization-wide and a project-scoped
  // row for the same capability list it once.
  orgsByPerm(capability) {
    const orgs = new Map();
    server_config.user.permissions
      .filter(o => o.capability === capability)
      .forEach(o => {
        const org = server_config.organizations[o.org];
        if (org) orgs.set(o.org, org.name);
      });
    return [...orgs];
  }
  // An organization gains its projects block only once one exists, so this is not always there.
  projectsOf(org) {
    return (server_config.organizations[org] || {}).projects || {};
  }
  get adminOrgs() {
    return this.orgsByPerm("ADMIN");
  }
  // Anyone who can read an organization, for the card whose tokens only ever show what they could see
  get readOrgs() {
    return this.orgsByPerm("READ");
  }
  get otaOrgs() {
    return this.orgsByPerm("OTAUPDATE");
  }
  // Where the user may let their AI assistant query - the token itself is not tied to any one of them
  get mcpOrgs() {
    return this.orgsByPerm("MCP");
  }
  // Who may see the firmware list: pushing it or flashing it both need to know what is there.
  get otaListOrgs() {
    return [...new Map([...this.orgsByPerm("OTAUPDATE"), ...this.orgsByPerm("OTAFLASH")])];
  }
  // The upload card is a separate element from the list, so the list hears about a new file by event
  onOtaChanged(e) {
    if (this.state.section === 'ota' && e.detail.org === this.state.org) this.getOtaFiles();
  }
  disconnectedCallback() {
    document.removeEventListener('frugaliot:otachanged', this.onOtaChanged);
    if (super.disconnectedCallback) super.disconnectedCallback();
  }
  connectedCallback() {
    this.onOtaChanged = this.onOtaChanged.bind(this);
    document.addEventListener('frugaliot:otachanged', this.onOtaChanged);
    // TODO-22 security this will be replaced by a subset of config.yaml,
    //  that is public, but in the same format, so safe to build on this for now
    // This should always succeed because index.html would have redirected to login.html if not logged in
    if (server_config) { // Already fetched, by the page or by another admin element beside this one
      this.loadAttributesFromURL();
      this.renderAndReplace();
      this.setDefaultOrganization();
      return;
    }
    GET("/config.json", {}, (err, json) => {
      if (err) {
        //if (err.message.includes("401")) { // This can happen if accessing from service worker which has /dashboard cached
          redirectToLogin();
        //} else {
        //  this.message(err);
        //}
        return;
      } else { // got config
        configSet(json);
        this.loadAttributesFromURL();
        this.renderAndReplace(); // TODO check, but should not need to renderAndReplace as render is (currently) fully static
        // setDefaultOrganization -> setOrganization already (lazily) loads whichever tab is active -
        // no need to separately fetch OTA/Admin data here too.
        this.setDefaultOrganization();
      }
    });
    //super.connectedCallback(); // Not doing as finishes with a re-render.
  }
  changeAttribute(name, value) {
    // Which section this is decides which data setOrganization goes on to fetch. Without this it
    // would stay at the do-nothing default of "Dashboard" and the card would sit there empty with
    // no request ever made.
    if (name === "section") {
      const section = this.adminSections().find((x) => x.key === value);
      if (section) this.state.activeSectionTitle = section.title;
    }
    // org - changes state, may need to get ota files and rerender
    super.changeAttribute(name, value);
  }
  projectDropdown(org) {
    if (!org) { return el('span', {textContent: "No projects to display until organization selected"}); }
    return el('select', {id: 'projects', name: 'project' /*onchange: this.onOrganization.bind(this)*/}, [
      //el('option', {value: "", textContent: "Not selected", selected: !this.state.value}),
      el('option', {value: "+", textContent: "All", selected: true}),
      Object.entries(this.projectsOf(org))
        .map(([pid, p]) => [ pid, p.name ])
        .map(([pid, name]) =>
          el('option', {value: pid, textContent: `${pid}: ${name}`, selected: false}))
    ]);
  }

  // Content behind an organization dropdown (OTA/Admin/Nodes/API tabs) should not show until an
  // organization is selected. contentFn is a MqttAdmin method, called with `this` bound.
  // A tab's content, or why there is none: no organization chosen, or one this tab is not about -
  // the OTA tab needs OTAUPDATE and the others ADMIN, and the shared dropdown offers both.
  gatedContent(section) {
    if (!this.state.org) return el('p', {textContent: "Select an organization to continue."});
    if (!this[section.orgs].some(([oid]) => oid === this.state.org)) {
      // A colon and the name, so the translated part is a whole sentence in every language rather
      // than a fragment that only reads correctly with English word order.
      return el('p', {i8n: false, textContent:
        `${getString("You do not have permission for this organization")}: ${this.state.org}`});
    }
    return section.content.call(this);
  }
  // An "Add X" button that expands into buildForm() once clicked, and stays expanded - used for the
  // "Add Project", "Add Platform" and "Add Farm" forms so they don't clutter the tab until the admin wants to add one.
  collapsibleArea(key, label, buildForm) {
    this.state.expanded = this.state.expanded || {};
    if (this.state.expanded[key]) {
      return buildForm.call(this);
    }
    // The label is translated before the "+" goes on, which would stop it being a key
    return el('button', {class: 'submit', type: 'button', i8n: false, textContent: `+ ${getString(label)}`, onclick: () => {
      this.state.expanded[key] = true;
      this.replaceElement(key, this.collapsibleArea(key, label, buildForm));
    }});
  }
  orgDropdown(org, list, id) {
    return el('section', {}, [
      el('label', {for: 'organizations', textContent: "Organization"}),
      el('select', {id: id, name: 'organization', onchange: this.onOrganization.bind(this)}, [
        org ? null : // Display unselected if haven't picked one
          el('option', {value: "", textContent: "Not selected", selected: true}),
        list.map(([oid, name]) =>
          el('option', {value: oid, textContent: `${oid}: ${name}`, selected: org == oid}))
      ]),
    ]);
  }
// Fetch ota files and display
  getOrDeleteOtaFiles(url, cb = () => {}) {
    GET(url, {}, (err, json) => {
      cb();
      if (err) {
        this.message(err.message);
        return;
      } else { // got config
        this.state.ota_files = json;
        this.replaceElement("ota_files", this.otaFilesList());
      }
    });
  }
  getOtaFiles(cb = () => {}) {
    if (this.state.org && this.otaListOrgs.map(o => o[0]).includes(this.state.org)) {
      this.getOrDeleteOtaFiles(`/ota_list/${this.state.org}`, cb);
    } else {
      cb();
    }
  }
  onOtaDelete(val, ev) {
    console.log(ev,val);
    this.getOrDeleteOtaFiles(`/ota_delete/${val}`);
  }
  /*
   * The flasher is a card of its own (cards.js), which may not be open - or even built - when the
   * ⚡ beside a file here is clicked. So this asks, and mqtt-projectback opens that card and
   * passes the request on to its mqtt-admin.
   */
  onOtaFlash(path) {
    document.dispatchEvent(new CustomEvent('frugaliot:flashfile',
      {detail: {org: this.state.org, path}}));
  }
  // Called by mqtt-projectback on the flash card, once it is open: the mqtt-flash is in this shadow root.
  flashRemote(org, path) {
    const flashEl = this.renderRoot.querySelector('mqtt-flash');
    if (!flashEl) { XXX(["flashRemote on an admin element that is not the flash section", this.state.section]); return; }
    flashEl.setRemoteSource(org, path);
  }
  /*
   * Posted here rather than by the browser: the server answers with a redirect to the `url` field
   * below, so a plain form submit left the whole page on /dashboard/ with no organization chosen -
   * away from the card that asked, and with the admin cards shut again.
   */
  onOtaUpload(ev) {
    ev.preventDefault();
    const form = ev.target;
    this.message("Uploading");
    postFormData('/ota_update', new FormData(form), (err, message) => {
      this.message(err ? err.message : message, !err);
      if (!err) form.reset();
      // The list is a card of its own, so it is told rather than called
      document.dispatchEvent(new CustomEvent('frugaliot:otachanged', {detail: {org: this.state.org}}));
    });
  }
  otaFilesList() {
    return this.state.ota_files.length === 0 ?
      el('p', {textContent: "No OTA files uploaded yet."}) :
      el('p', {}, this.state.ota_files.map(f => [
        hasCapability(this.state.org, 'OTAFLASH') // no flash card to send it to otherwise
          ? el('span', {class: 'pseudolink otaicon', title: "Flash this over USB", textContent: '⚡', onclick: this.onOtaFlash.bind(this, f)})
          : null,
        // The basket alone deletes; the name beside it downloads, which is what a name invites.
        hasCapability(this.state.org, 'OTAUPDATE')
          ? el('span', {class: 'pseudolink otaicon', title: "Delete this firmware", textContent: '🗑', onclick: this.onOtaDelete.bind(this,`${this.state.org}/${f}`)})
          : null,
        el('a', {href: `/ota_get/${this.state.org}/${f}`, download: `${f.replace(/\//g, '-')}-firmware.bin`,
          title: getString("Download this firmware"), textContent: f, i8n: false}),
        el('br', {}),
        ])
      );
  }
  // Fetch people and display
  getOrChangeAdminPeople(url, cb = () => {}) {
    GET(url, {}, (err, json) => {
      cb();
      if (err) {
        this.message(err.message);
        return;
      } else { // got config
        this.state.people_list = json; // { peopleperms, people }
        this.replaceElement("people_perms_list", this.peoplePermList());
        this.replaceElement("people_list", this.peopleList());
      }
    });
  }
  // Which nodes have enrolled, and forgetting one so it can enrol again.
  /*
   * The organization's enrolment secrets (SECURITY.md S10).
   *
   * Its own request, not part of /config.json, which is served to every logged-in user. Fetched
   * only when the admin asks to see them, so an open Nodes card does not put a secret on screen.
   */
  getEnrolmentSecrets() {
    if (!this.state.org) return;
    GET(`/enrolment_secret/${this.state.org}`, {}, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.enrolment = json;   // {org, secrets, enrol_url} - enrol_url unused, see enrolmentSecretsList
      this.replaceElement("enrolment_secrets", this.enrolmentSecretsList());
    });
  }
  onEnrolmentSecretAdd() {
    POST(`/enrolment_secret/${this.state.org}`, {}, (err, json) => {
      this.message(err ? err.message : (json && json.message) || getString("Added"), false);
      this.getEnrolmentSecrets();
    });
  }
  onEnrolmentSecretDelete(secret) {
    // Irreversible for any node still holding it, and those nodes cannot be told - they are the
    // ones not yet enrolled, so nothing on the server knows they exist.
    if (!window.confirm(
      getString("Withdraw this enrolment secret?") + "\n\n" +
      getString("Any node flashed with it that has not enrolled yet will be refused and will need " +
        "reflashing. Nodes that have already enrolled are unaffected - they never present it again."))) return;
    DELETE(`/enrolment_secret/${this.state.org}`, {secret}, (err, json) => {
      this.message(err ? err.message : (json && json.message) || getString("Withdrawn"), false);
      this.getEnrolmentSecrets();
    });
  }
  enrolmentSecretsList() {
    const e = this.state.enrolment;
    if (!e) {
      return el('p', {}, [
        el('span', {class: 'pseudolink', textContent: "Show enrolment secrets",
          onclick: this.getEnrolmentSecrets.bind(this)}),
      ]);
    }
    return el('div', {}, [
      ...(e.secrets.length ? [
        el('p', {textContent: "Put this in platformio-secrets-local.ini, which is not committed:"}),
        ...e.secrets.map((secret) => el('p', {}, [
          el('span', {class: 'pseudolink', textContent: ' 🗑 ',
            onclick: this.onEnrolmentSecretDelete.bind(this, secret)}),
          el('code', {i8n: false, class: 'enrolment__line', textContent:
            `'-D SYSTEM_MQTT_ENROL_SECRET="${secret}"'`}),
        ])),
        /*
         * The organization, which the firmware otherwise defaults to "dev". A secret is only
         * accepted for its own organization, so without this line a node flashed with this
         * secret enrols into "dev" and is refused - on the production server as much as any other.
         */
        el('p', {}, [
          el('code', {i8n: false, class: 'enrolment__line', textContent:
            `'-D SYSTEM_FRUGAL_ORG="${e.org || this.state.org}"'`}),
        ]),
        /*
         * The host, and this server's own enrolment URL, for anyone building against something
         * other than the production server the firmware defaults to.
         *
         * SYSTEM_MQTT_HOST is a HOST, derived from the broker URL rather than being it: that URL is
         * the WebSocket address a browser uses through the reverse proxy, while the firmware
         * resolves this string as a DNS name and connects to 1883. Handing over the URL gives
         * "DNS Failed ... -54" on a node that has already enrolled, so it reads as an enrolment
         * fault and is not one.
         */
        el('p', {textContent:
          "And these two, if you are not building against the production server:"}),
        el('p', {}, [
          el('code', {i8n: false, class: 'enrolment__line', textContent:
            `'-D SYSTEM_MQTT_HOST="${brokerHost(server_config.mqtt && server_config.mqtt.broker)}"'`}),
          el('br', {}),
          el('code', {i8n: false, class: 'enrolment__line', textContent:
            // From this page's own address, not the server's idea of it: the browser reached the
            // server the way a node will, while behind a reverse proxy the server sees only
            // 127.0.0.1:8080 - which is what production handed out, baked into node builds
            `'-D SYSTEM_MQTT_ENROL_URL="${window.location.origin}/enrol"'`}),
        ]),
      ] : [el('p', {textContent:
        "This organization has no enrolment secret, so no new node can enrol. Add one."})]),
      el('button', {class: 'submit', type: 'button', textContent: "Add another enrolment secret",
        onclick: this.onEnrolmentSecretAdd.bind(this)}),
    ]);
  }
  getEnrolledNodes(cb = () => {}) {
    if (!this.state.org) { cb(); return; }
    GET(`/nodes_list/${this.state.org}`, {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.enrolled_nodes = json; // [{ project, nodeid, lora, enrolled_at }]
      this.replaceElement("enrolled_nodes", this.enrolledNodesList());
    });
  }
  /*
   * The Pis bridging to this server, and whether each is currently connected.
   *
   * Two independent answers, which is the point of showing both. "Last check-in" is the server's
   * own record of that Pi collecting replicated logins, so it says the Pi is alive and talking
   * HTTP. "Bridge" is the broker's retained state for that account, so it says the MQTT relay
   * itself is up. A Pi with a broken bridge still checks in, and that difference is exactly what
   * is hard to see from production any other way.
   */
  getBridges(cb = () => {}) {
    if (!this.state.org) { cb(); return; }
    GET(`/bridges_list/${this.state.org}`, {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.bridges = json; // [{ site, account, created_at, last_pull }]
      this.subscribeBridgeState();
      this.replaceElement("bridges_list", this.bridgesList());
    });
  }
  /*
   * Watch each bridge's connection state.
   *
   * One subscription per bridge rather than the "+" wildcard, because mqtt_deliver matches an
   * incoming topic with topicMatches, which understands a trailing "/#" and nothing else - a "+" in
   * the middle is compared literally, so the broker would send the messages and none would ever be
   * delivered to this callback. Exact topics are narrower anyway, and the retained value arrives
   * immediately, so a state appears without waiting for anything to change.
   *
   * Tracked in a Set because mqtt_subscribe does not de-duplicate: without this, every refresh and
   * every organization change would add another copy of the same subscription.
   */
  subscribeBridgeState() {
    this.state.bridge_state = this.state.bridge_state || {};
    this.state.bridge_subscribed = this.state.bridge_subscribed || new Set();
    for (const b of (this.state.bridges || [])) {
      const topic = `$SYS/broker/connection/${b.account}/state`;
      if (this.state.bridge_subscribed.has(topic)) continue;
      this.state.bridge_subscribed.add(topic);
      // (topic, msg, retained) - the first argument is the topic, not the message
      mqtt_subscribe(topic, (_topic, msg) => {
        this.state.bridge_state[b.account] = String(msg);
        this.replaceElement("bridges_list", this.bridgesList());
      });
    }
  }
  bridgesList() {
    const bridges = this.state.bridges;
    if (!bridges || !bridges.length) {
      return el('p', {textContent:
        "No Pi bridges to this server for this organization. A bridge relays a Pi's readings here " +
        "while the Pi carries on working on its own - see INSTALLATION.md step 11."});
    }
    const state = this.state.bridge_state || {};
    return el('table', {class: 'nodestates'}, [
      el('tr', {}, [
        el('th', {textContent: "Site"}), el('th', {textContent: "Bridge"}),
        el('th', {textContent: "Last check-in"}), el('th', {textContent: "Added"}),
      ]),
      ...bridges.map((b) => {
        // Three states, not two: nothing received yet is not the same as "down", and saying
        // "Unknown" avoids reporting a healthy bridge as broken while the retained message is still
        // in flight or when this login has not been granted the $SYS topic.
        const raw = state[b.account];
        const up = (raw === undefined) ? { label: "Unknown", hint: "No state received from the broker yet" }
          : (raw === '1') ? { label: "Up", hint: "The broker reports this bridge connected" }
          : { label: "DOWN", hint: "The broker reports this bridge not connected" };
        return el('tr', {}, [
          el('td', {i8n: false, textContent: b.site}),
          el('td', {i8n: false, title: getString(up.hint), textContent: getString(up.label)}),
          el('td', {i8n: false, textContent: b.last_pull ? this.formatLastSeen(new Date(b.last_pull).toISOString()) : getString("Never seen")}),
          el('td', {i8n: false, textContent: b.created_at ? this.formatLastSeen(new Date(b.created_at).toISOString()) : ''}),
        ]);
      }),
    ]);
  }
  /*
   * Add a bridge, or re-issue an existing one's credentials.
   *
   * The result is shown once and is not stored anywhere it can be read back: the password is
   * derived from a server secret and this row's timestamp, so the only copy is the one you put into
   * the Pi's configuration. Re-running for the same site mints new ones and revokes the old, which
   * is what makes it the way to recover from having lost them.
   */
  onBridgeAdd() {
    const input = this.state.elements.bridge_site;
    const site = (input && input.value || '').trim();
    if (!site) { this.message(getString("Give the Pi a short name first")); return; }
    if (this.state.bridges && this.state.bridges.some((b) => b.site === site)
        && !window.confirm(
          getStringWith('"%s" already exists.', site) + "\n\n" +
          getString("Adding it again issues a new broker password and a new replica token, and the " +
            "ones that Pi is using now stop working. It will stay disconnected until you put the " +
            "new ones into its configuration and restart its broker."))) return;
    POST(`/bridge_add/${this.state.org}`, { site }, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.new_bridge = json;   // shown once, below
      this.getBridges();              // refreshes the table and re-renders the card
      this.replaceElement("bridge_new", this.newBridgeDetails());
    });
  }
  /*
   * What the Pi needs, once. Deliberately not fetchable again: there is no route that reads a
   * bridge's password back, so losing it means issuing a new one.
   */
  newBridgeDetails() {
    const b = this.state.new_bridge;
    if (!b) return el('span', {});
    return el('div', {class: 'bridge-new'}, [
      el('h4', {textContent: "Copy these now - they are not shown again"}),
      // el() will not translate a string containing ':' or '/', so ask for it directly
      el('p', {i8n: false, textContent: getString(
        "Run this on the Pi, in the directory the server is installed in. Replace the placeholder " +
        "with this server's fully-qualified name - the one on its certificate, which you can check " +
        "by opening https:// that name in a browser. It will then ask for the broker password and " +
        "for the replica token, in that order, so have both of the values below to hand.")}),
      el('pre', {i8n: false, textContent: b.command}),
      el('table', {class: 'nodestates'}, [
        el('tr', {}, [el('th', {textContent: "Broker account"}), el('td', {i8n: false, textContent: b.account})]),
        el('tr', {}, [el('th', {textContent: "Broker password"}), el('td', {i8n: false, textContent: b.password})]),
        el('tr', {}, [el('th', {textContent: "Replica token"}), el('td', {i8n: false, textContent: b.replica_token})]),
      ]),
      el('p', {i8n: false, textContent: getString(
        "Two credentials for two different connections: the password is what the MQTT bridge logs " +
        "in with on port 8883, and the token is what lets that Pi pull this organization's logins " +
        "over HTTPS, so the same people can log in there too. The token can be skipped - press " +
        "Enter at its prompt - and added later by doing this again. Neither is asked for on the " +
        "command line, so that neither ends up in the Pi's shell history.")}),
    ]);
  }
  bridgesRestContent() {
    return el('div', {}, [
      this.refreshableHeading("Bridged Pis", this.getBridges),
      el('p', {textContent:
        "A bridge relays a Pi's readings to this server, so its nodes appear here too, while the " +
        "Pi carries on recording and serving on its own whenever the link is down. \"Bridge\" is " +
        "the broker's live view of the relay; \"Last check-in\" is when that Pi last collected " +
        "this organization's logins, which it does over HTTP - so a Pi can be checking in while " +
        "its bridge is down, and the two together say which half is broken."}),
      this.state.elements.bridges_list = this.bridgesList(),
      el('section', {}, [
        el('h3', {textContent: "Add a bridge"}),
        el('p', {textContent:
          "Give the Pi a short name - it becomes its broker account and cannot be changed later " +
          "without reconfiguring that Pi. Lower-case letters, digits and hyphens."}),
        el('div', {}, [
          this.state.elements.bridge_site = el('input',
            {i8n: false, type: 'text', name: 'site', placeholder: 'pi4', size: 16}),
          el('button', {textContent: "Add", onclick: this.onBridgeAdd.bind(this)}),
        ]),
        this.state.elements.bridge_new = this.newBridgeDetails(),
      ]),
    ]);
  }
  /*
   * Where this organization's readings are forwarded, besides the CSV files - OpenSearch, Google
   * Sheets. What can be added, and the fields each takes, comes from the server (GET /forwarders),
   * so a new type or field there needs nothing here. The server never sends a secret back: a
   * stored one is shown as "set", and leaving it blank when changing a forwarder keeps it.
   *
   * Changes take effect at once - the server tells the logger, which stops the old forwarders and
   * starts the new without a restart. Ones from the organization's configuration file are listed
   * so the picture is complete, but can only be changed by editing that file.
   */
  getForwarders(cb = () => {}) {
    if (!this.state.org) { cb(); return; }
    GET(`/forwarders/${this.state.org}`, {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.forwarders = json; // { types, forwarders: [...], fromFile: [...] }
      this.replaceElement("forwarders_list", this.forwardersList());
      this.replaceElement("forwarder_form", this.forwarderForm());
    });
  }
  // One line saying where a forwarder sends, without anything secret
  forwarderSummary(f) {
    const c = f.config || {};
    if (f.type === 'opensearch') return c.node || '';
    if (f.type === 'gsheet') {
      const n = (c.topics || []).length;
      return `${c.sheet ? c.sheet + ', ' : ''}${getStringWith('every %s s', c.intervalSeconds)}, ${getStringWith('%s topics', n)}`;
    }
    return c.node || c.url || '';
  }
  forwardersList() {
    const data = this.state.forwarders;
    if (!data) return el('p', {textContent: "Loading..."});
    const typeLabel = (t) => (data.types[t] && data.types[t].label) || t;
    const rows = [...data.forwarders, ...data.fromFile];
    if (!rows.length) {
      return el('p', {textContent:
        "This organization forwards its readings nowhere. They are still recorded in the CSV files " +
        "and charted in Grafana - add a forwarder to send them somewhere as well."});
    }
    return el('table', {class: 'nodestates'}, [
      el('tr', {}, [
        el('th', {textContent: "Name"}), el('th', {textContent: "Type"}),
        el('th', {textContent: "Sends to"}), el('th', {textContent: "State"}), el('th', {textContent: ""}),
      ]),
      ...rows.map((f) => el('tr', {}, [
        el('td', {i8n: false, textContent: f.name}),
        el('td', {i8n: false, textContent: typeLabel(f.type)}),
        el('td', {i8n: false, textContent: this.forwarderSummary(f)}),
        el('td', {i8n: false, textContent: f.source === 'file' ? getString("From the file")
          : f.enabled ? getString("On") : getString("Off")}),
        el('td', {}, f.source === 'file' ? [] : [
          el('button', {type: 'button', textContent: "Edit", onclick: () => this.onForwarderEdit(f)}),
          el('button', {type: 'button', textContent: "Delete", onclick: () => this.onForwarderDelete(f)}),
          ...(f.enabled && f.type.startsWith('opensearch') ? [
            el('button', {type: 'button', class: 'forwarder-backfill', textContent: "Send earlier readings...", onclick: () => this.onBackfillOpen(f)}),
          ] : []),
        ]),
      ])),
    ]);
  }
  onForwarderEdit(f) {
    this.state.forwarder_form = { id: f.id, type: f.type, row: f };
    this.replaceElement("forwarder_form", this.forwarderForm());
  }
  onForwarderDelete(f) {
    if (!window.confirm(getStringWith('Delete "%s"?', f.name) + "\n\n" +
      getString("Readings stop being sent to it straight away. Nothing already sent is removed from there."))) return;
    POST(`/forwarders/${this.state.org}/delete`, { id: f.id }, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.message(json.applied === false ? getString("Deleted, but the logger could not be told - it will take effect at the next restart") : "");
      this.getForwarders();
    });
  }
  // The inputs for one type's fields. `row` is the forwarder being changed, if any.
  forwarderFields(def, row) {
    const config = (row && row.config) || {};
    const secretsSet = (row && row.secretsSet) || [];
    this.state.forwarder_inputs = {};
    return def.fields.map((fd) => {
      let input;
      if (fd.kind === 'boolean') {
        input = el('input', {i8n: false, type: 'checkbox', checked: !!config[fd.key]});
      } else if (fd.kind === 'topics') {
        // A textarea's starting text is its content - it has no value attribute
        input = el('textarea', {i8n: false, rows: 4, cols: 50, textContent: (config[fd.key] || []).join('\n')});
      } else {
        input = el('input', {i8n: false, size: 50,
          type: fd.secret ? 'password' : fd.kind === 'int' ? 'number' : 'text',
          autocomplete: 'off',
          value: fd.secret ? '' : (config[fd.key] === undefined ? '' : String(config[fd.key])),
          placeholder: fd.secret && secretsSet.includes(fd.key) ? getString("set - leave blank to keep it") : ''});
      }
      this.state.forwarder_inputs[fd.key] = input;
      return el('p', {}, [
        el('label', {}, [el('span', {textContent: fd.label + (fd.required ? ' *' : '')}), el('br', {}), input]),
        fd.help ? el('br', {}) : null,
        fd.help ? el('small', {textContent: fd.help}) : null,
      ]);
    });
  }
  // What the inputs hold, in the form the server takes. Blank means "not set".
  forwarderConfigFromInputs(def) {
    const config = {};
    for (const fd of def.fields) {
      const input = this.state.forwarder_inputs[fd.key];
      if (!input) continue;
      if (fd.kind === 'boolean') { config[fd.key] = !!input.checked; continue; }
      const v = (input.value || '').trim();
      if (fd.kind === 'topics') config[fd.key] = v.split('\n').map((t) => t.trim()).filter(Boolean);
      else if (v !== '') config[fd.key] = fd.kind === 'int' ? Number(v) : v;
    }
    return config;
  }
  onForwarderTypeChange(e) {
    this.state.forwarder_form = { type: e.target.value };
    this.replaceElement("forwarder_form", this.forwarderForm());
  }
  onForwarderSave() {
    const form = this.state.forwarder_form;
    const def = this.state.forwarders.types[form.type];
    const name = (this.state.elements.forwarder_name.value || '').trim();
    if (!name) { this.message(getString("Give it a name first")); return; }
    POST(`/forwarders/${this.state.org}`, {
      id: form.id, type: form.type, name,
      enabled: this.state.elements.forwarder_enabled.checked,
      config: this.forwarderConfigFromInputs(def),
    }, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.forwarder_form = null;
      this.message(json.applied === false
        ? getString("Saved, but the logger could not be told - it will take effect at the next restart") : "");
      this.getForwarders();
    });
  }
  forwarderForm() {
    const data = this.state.forwarders;
    if (!data) return el('span', {});
    const form = this.state.forwarder_form;
    if (!form) {
      return el('button', {class: 'submit', type: 'button', i8n: false, textContent: `+ ${getString("Add a forwarder")}`, onclick: () => {
        this.state.forwarder_form = { type: Object.keys(data.types)[0] };
        this.replaceElement("forwarder_form", this.forwarderForm());
      }});
    }
    const def = data.types[form.type];
    const row = form.row;
    return el('div', {class: 'forwarder-form'}, [
      el('h4', {textContent: row ? "Change this forwarder" : "Add a forwarder"}),
      row ? el('p', {i8n: false, textContent: def.label})
        : el('p', {}, [
          el('label', {}, [el('span', {textContent: "Type"}), el('br', {}),
            el('select', {onchange: this.onForwarderTypeChange.bind(this)},
              Object.entries(data.types).map(([k, t]) =>
                el('option', {i8n: false, value: k, textContent: t.label, selected: k === form.type}))),
          ]),
        ]),
      el('p', {textContent: def.help}),
      // Fixed links the server describes the type with - e.g. the Apps Script to copy for Google Sheets
      ...(def.links || []).filter((l) => /^https:\/\//.test(l.url)).map((l) =>
        el('p', {}, [el('a', {class: 'forwarder-link', href: l.url, target: '_blank', rel: 'noopener', textContent: l.label})])),
      el('p', {}, [el('label', {}, [el('span', {textContent: "Name"}), el('br', {}),
        this.state.elements.forwarder_name = el('input', {i8n: false, type: 'text', size: 30,
          value: row ? row.name : '', placeholder: def.label})])]),
      ...this.forwarderFields(def, row),
      el('p', {}, [el('label', {}, [
        this.state.elements.forwarder_enabled = el('input', {i8n: false, type: 'checkbox', checked: row ? row.enabled : true}),
        ' ', el('span', {textContent: "Active (untick to pause; the settings are kept)"})])]),
      el('button', {class: 'submit', type: 'button', textContent: "Save", onclick: this.onForwarderSave.bind(this)}),
      el('button', {type: 'button', textContent: "Cancel", onclick: () => {
        this.state.forwarder_form = null;
        this.replaceElement("forwarder_form", this.forwarderForm());
      }}),
    ]);
  }
  /*
   * Sending an OpenSearch forwarder the readings already recorded, from a day on. The server does it in
   * the background and this asks every couple of seconds how far it has got.
   */
  onBackfillOpen(f) {
    this.state.backfill = { f };
    this.replaceElement("forwarder_backfill", this.backfillPanel());
  }
  onBackfillStart() {
    const b = this.state.backfill;
    const since = this.state.elements.backfill_since.value;
    const dryRun = this.state.elements.backfill_dry.checked;
    POST(`/forwarders/${this.state.org}/backfill`, { id: b.f.id, since: since || undefined, dryRun }, (err) => {
      if (err) { this.message(err.message); return; }
      this.message("");
      this.backfillPoll();
    });
  }
  backfillPoll() {
    const b = this.state.backfill;
    if (!b) return;
    GET(`/forwarders/${this.state.org}/backfill/${b.f.id}`, {}, (err, json) => {
      if (err) { this.message(err.message); return; }
      b.job = json;
      this.replaceElement("forwarder_backfill", this.backfillPanel());
      if (json.running) { clearTimeout(b.timer); b.timer = setTimeout(() => this.backfillPoll(), 2000); }
    });
  }
  backfillStatus(job) {
    if (!job || (!job.running && !job.startedAt)) return '';
    if (job.running) return getStringWith('Sending... %s readings so far', job.sent);
    if (job.error) return getStringWith('Stopped: %s', job.error);
    return getStringWith(job.dryRun ? 'Would send %s readings' : 'Sent %s readings', job.sent);
  }
  backfillPanel() {
    const b = this.state.backfill;
    if (!b) return el('span', {});
    const running = b.job && b.job.running;
    return el('div', {class: 'forwarder-form'}, [
      el('h4', {i8n: false, textContent: b.f.name}),
      el('p', {textContent:
        "Sends the readings already recorded in the CSV files, which this forwarder did not see because it " +
        "was off or OpenSearch was down. It is safe to repeat: a reading already there is replaced, not doubled."}),
      el('p', {}, [el('label', {}, [el('span', {textContent: "From this day on (leave empty for everything)"}), el('br', {}),
        this.state.elements.backfill_since = el('input', {i8n: false, type: 'date'})])]),
      el('p', {}, [el('label', {}, [
        this.state.elements.backfill_dry = el('input', {i8n: false, type: 'checkbox'}),
        ' ', el('span', {textContent: "Only count them, send nothing"})])]),
      el('button', {class: 'submit backfill-start', type: 'button', textContent: "Start", disabled: !!running, onclick: this.onBackfillStart.bind(this)}),
      el('button', {type: 'button', textContent: "Close", onclick: () => {
        clearTimeout(b.timer);
        this.state.backfill = null;
        this.replaceElement("forwarder_backfill", this.backfillPanel());
      }}),
      el('p', {class: 'backfill-status', i8n: false, textContent: this.backfillStatus(b.job)}),
    ]);
  }
  forwardersRestContent() {
    return el('div', {}, [
      this.refreshableHeading("Forwarders", this.getForwarders),
      el('p', {textContent:
        "Readings are always recorded in the CSV files, and charted in Grafana from them. A forwarder " +
        "also sends each reading, as it is logged, somewhere else - OpenSearch to search and browse " +
        "them, or Google Sheets to add a row of values every so often. Changes apply straight away."}),
      this.state.elements.forwarders_list = this.forwardersList(),
      el('section', {}, [this.state.elements.forwarder_form = this.forwarderForm()]),
      el('section', {}, [this.state.elements.forwarder_backfill = this.backfillPanel()]),
    ]);
  }
  /*
   * Letting Grafana read this organization's readings. A token is what Grafana presents to the
   * server, so the one thing an administrator has to do is make one and tell Grafana about it - which
   * this card makes as short as it can: the token is shown once with a data source file that already
   * holds it, and the starter dashboard comes with this server and organization filled in.
   *
   * A token is read-only and for this organization only. The server keeps only a hash of it, so it
   * cannot be shown again - making one with the same name replaces it, which is how to recover.
   */
  getGrafanaTokens(cb = () => {}) {
    if (!this.state.org) { cb(); return; }
    GET(`/grafana_token/${this.state.org}`, {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.grafana_tokens = json; // [{ name, created_at, last_used, mine }] - yours, or all of them for an administrator
      this.replaceElement("grafana_list", this.grafanaList());
    });
  }
  grafanaList() {
    const tokens = this.state.grafana_tokens;
    if (!tokens || !tokens.length) {
      return el('p', {textContent: "No Grafana has been given access to this organization yet."});
    }
    return el('table', {class: 'nodestates'}, [
      el('tr', {}, [
        el('th', {textContent: "Name"}), el('th', {textContent: "Made"}),
        el('th', {textContent: "Last used"}), el('th', {textContent: "Whose"}), el('th', {textContent: ""}),
      ]),
      ...tokens.map((t) => el('tr', {}, [
        el('td', {i8n: false, textContent: t.name}),
        el('td', {i8n: false, textContent: this.formatLastSeen(new Date(t.created_at).toISOString())}),
        el('td', {i8n: false, textContent: t.last_used
          ? this.formatLastSeen(new Date(t.last_used).toISOString()) : getString("Never")}),
        el('td', {textContent: t.mine ? "Yours" : "Another user's"}),
        el('td', {}, [el('button', {type: 'button', textContent: "Revoke", onclick: () => this.onGrafanaRevoke(t)})]),
      ])),
    ]);
  }
  onGrafanaTokenAdd() {
    const name = (this.state.elements.grafana_name.value || '').trim();
    if (!name) { this.message(getString("Give it a name first")); return; }
    if (this.state.grafana_tokens && this.state.grafana_tokens.some((t) => t.name === name)
        && !window.confirm(getStringWith('"%s" already exists.', name) + "\n\n" +
          getString("Making it again replaces its token, and the Grafana using the old one stops working until it is given the new one."))) return;
    POST(`/grafana_token/${this.state.org}`, { name }, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.grafana_new = json;  // { org, name, token } - shown once, below
      this.getGrafanaTokens();
      this.replaceElement("grafana_new", this.grafanaNewDetails());
    });
  }
  onGrafanaRevoke(t) {
    if (!window.confirm(getStringWith('Revoke "%s"?', t.name) + "\n\n" +
      getString("The Grafana using it stops being able to read this organization straight away."))) return;
    POST(`/grafana_token/${this.state.org}/revoke`, { name: t.name }, (err) => {
      if (err) { this.message(err.message); return; }
      if (this.state.grafana_new && this.state.grafana_new.name === t.name) this.state.grafana_new = null;
      this.getGrafanaTokens();
      this.replaceElement("grafana_new", this.grafanaNewDetails());
    });
  }
  // What Grafana's provisioning reads to create the data source - the same settings as adding it by
  // hand. The values are quoted (JSON strings are valid YAML) so nothing in a name can break the file.
  grafanaDataSourceYaml(org, origin, token) {
    return [
      `# Frugal IoT data source for Grafana - organization ${JSON.stringify(org)}. Contains a token: keep it private.`,
      '# Put this in Grafana\'s provisioning/datasources folder and restart Grafana, or enter the same',
      '# values by hand: Connections > Data sources > Add > Infinity, Authentication: Bearer Token.',
      'apiVersion: 1',
      'datasources:',
      `  - name: ${JSON.stringify(`Frugal IoT ${org}`)}`,
      '    type: yesoreyeram-infinity-datasource',
      `    uid: ${JSON.stringify(`frugaliot-${org}`)}`,
      '    access: proxy',
      '    jsonData:',
      '      auth_method: bearerToken',
      '      allowedHosts:',
      `        - ${JSON.stringify(origin)}`,
      '    secureJsonData:',
      `      bearerToken: ${JSON.stringify(token)}`,
      '',
    ].join('\n');
  }
  // A button that puts `text` on the clipboard. Where the browser will not (no secure context), the text
  // is left selected so it can be copied by hand.
  copyButton(text, getTarget) {
    const btn = el('button', {type: 'button', class: 'copy-button', textContent: "Copy"});
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = getString("Copied");
      } catch (err) {
        const target = getTarget && getTarget();
        if (target && window.getSelection) {
          const range = document.createRange();
          range.selectNodeContents(target);
          window.getSelection().removeAllRanges();
          window.getSelection().addRange(range);
        }
        btn.textContent = getString("Press Ctrl-C or Cmd-C to copy");
      }
    };
    return btn;
  }
  grafanaNewDetails() {
    const n = this.state.grafana_new;
    if (!n) return el('span', {});
    const origin = window.location.origin;
    return el('div', {class: 'grafana-new'}, [
      el('h4', {textContent: "Copy this now - it is not shown again"}),
      el('table', {class: 'nodestates'}, [
        el('tr', {}, [el('th', {textContent: "Token"}), (() => {
          const td = el('td', {i8n: false, textContent: n.token});
          return el('td', {}, [td, this.copyButton(n.token, () => td)]);
        })()]),
        el('tr', {}, [el('th', {textContent: "Allowed host"}), el('td', {i8n: false, textContent: origin})]),
      ]),
      el('p', {textContent:
        "In Grafana, add a data source of type Infinity, with Authentication set to Bearer Token and " +
        "the token above, and the allowed host above. Or let this do it:"}),
      el('p', {}, [el('a', {class: 'grafana-datasource-download', download: `frugaliot-${n.org}-datasource.yaml`,
        href: 'data:text/yaml;charset=utf-8,' + encodeURIComponent(this.grafanaDataSourceYaml(n.org, origin, n.token)),
        textContent: "Download the data source file"})]),
    ]);
  }
  /*
   * Tokens that let the user's own AI assistant (Claude, ChatGPT...) query this server through /mcp (frugal-iot-server issue #44).
   * Unlike Grafana's they belong to the user, not to the organization on the card: each request is
   * checked against MCP and READ on whatever organization it touches, so one token covers them all.
   */
  getMcpTokens(cb = () => {}) {
    GET('/tokens/mcp', {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.mcp_tokens = json; // [{ name, created_at, last_used }] - always only your own
      this.replaceElement("mcp_list", this.mcpList());
    });
  }
  mcpList() {
    const tokens = this.state.mcp_tokens;
    if (!tokens || !tokens.length) {
      return el('p', {textContent: "No AI assistant has been given a token yet."});
    }
    return el('table', {class: 'nodestates'}, [
      el('tr', {}, [
        el('th', {textContent: "Name"}), el('th', {textContent: "Made"}),
        el('th', {textContent: "Last used"}), el('th', {textContent: ""}),
      ]),
      ...tokens.map((t) => el('tr', {}, [
        el('td', {i8n: false, textContent: t.name}),
        el('td', {i8n: false, textContent: this.formatLastSeen(new Date(t.created_at).toISOString())}),
        el('td', {i8n: false, textContent: t.last_used
          ? this.formatLastSeen(new Date(t.last_used).toISOString()) : getString("Never")}),
        el('td', {}, [el('button', {type: 'button', textContent: "Revoke", onclick: () => this.onMcpRevoke(t)})]),
      ])),
    ]);
  }
  onMcpTokenAdd() {
    const name = (this.state.elements.mcp_name.value || '').trim();
    if (!name) { this.message(getString("Give it a name first")); return; }
    if (this.state.mcp_tokens && this.state.mcp_tokens.some((t) => t.name === name)
        && !window.confirm(getStringWith('"%s" already exists.', name) + "\n\n" +
          getString("Making it again replaces its token, and the assistant using the old one stops working until it is given the new one."))) return;
    POST('/tokens/mcp', { name }, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.mcp_new = json;  // { purpose, name, token } - shown once, below
      this.getMcpTokens();
      this.replaceElement("mcp_new", this.mcpNewDetails());
    });
  }
  onMcpRevoke(t) {
    if (!window.confirm(getStringWith('Revoke "%s"?', t.name) + "\n\n" +
      getString("The assistant using it stops being able to read straight away."))) return;
    POST('/tokens/mcp/revoke', { name: t.name }, (err) => {
      if (err) { this.message(err.message); return; }
      if (this.state.mcp_new && this.state.mcp_new.name === t.name) this.state.mcp_new = null;
      this.getMcpTokens();
      this.replaceElement("mcp_new", this.mcpNewDetails());
    });
  }
  // The server name is in the command so that a person with servers in two places can tell them apart
  // in the assistant, where it is the name the tools are listed under. Only Claude Code takes the whole
  // setup as one command; the wiki page has the others.
  mcpNewDetails() {
    const n = this.state.mcp_new;
    if (!n) return el('span', {});
    const command = `claude mcp add --scope user --transport http frugal-iot ${window.location.origin}/mcp --header "Authorization: Bearer ${n.token}"`;
    return el('div', {class: 'mcp-new'}, [
      el('h4', {textContent: "Copy this now - it is not shown again"}),
      el('table', {class: 'nodestates'}, [
        el('tr', {}, [el('th', {textContent: "Token"}), (() => {
          const td = el('td', {i8n: false, textContent: n.token});
          return el('td', {}, [td, this.copyButton(n.token, () => td)]);
        })()]),
      ]),
      el('p', {textContent: "In Claude Code, run:"}),
      (() => {
        const pre = el('pre', {i8n: false, textContent: command});
        return el('div', {}, [pre, this.copyButton(command, () => pre)]);
      })(),
      el('p', {}, [
        getString("For Claude Desktop, ChatGPT and other assistants, see:"), ' ',
        el('a', {i8n: false, href: AI_WIKI_PAGE, target: '_blank', rel: 'noopener', textContent: 'Using AI with Frugal IoT'}),
      ]),
    ]);
  }
  mcpRestContent() {
    return el('div', {}, [
      this.refreshableHeading("AI assistants", this.getMcpTokens),
      el('p', {textContent:
        "An AI assistant such as Claude or ChatGPT can answer questions about the readings you can see - " +
        "trends, comparisons, which nodes went over their limits - using your own account with it. A " +
        "token lets your assistant reach this server as you: it reads what you may read, in each " +
        "organization where you also have MCP permission, and nothing else. It stops working if your " +
        "access does."}),
      this.state.elements.mcp_list = this.mcpList(),
      el('section', {}, [
        el('h3', {textContent: "Give an AI assistant access"}),
        el('p', {textContent: "Name it for the computer it is on, so it can be revoked on its own."}),
        el('div', {}, [
          this.state.elements.mcp_name = el('input', {i8n: false, type: 'text', size: 24, placeholder: 'my-laptop'}),
          el('button', {textContent: "Make a token", onclick: this.onMcpTokenAdd.bind(this)}),
        ]),
        this.state.elements.mcp_new = this.mcpNewDetails(),
      ]),
    ]);
  }
  /*
   * A login to this server's OpenSearch for OpenSearch Dashboards running on the organization's own
   * computer. The server makes it (and a role that limits it to this organization) and shows the
   * password once, with the lines to put in Dashboards' configuration.
   */
  getOpenSearchAccess(cb = () => {}) {
    if (!this.state.org) { cb(); return; }
    GET(`/opensearch_access/${this.state.org}`, {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      this.state.opensearch_access = json; // { available, reason?, exists, hosts, username, index }
      this.replaceElement("opensearch_status", this.openSearchStatus());
    });
  }
  openSearchStatus() {
    const a = this.state.opensearch_access;
    if (!a) return el('span', {});
    if (!a.available) return el('p', {class: 'opensearch-unavailable', textContent: a.reason});
    return el('div', {}, [
      el('p', {textContent: a.exists
        ? getStringWith("You have a login: %s. Making another replaces its password, and your Dashboards stops working until it is given the new one.", a.username)
        : "You have no login yet."}),
      el('div', {}, [
        el('button', {type: 'button', class: 'opensearch-make', textContent: a.exists ? "Replace the password" : "Make a login",
          onclick: this.onOpenSearchMake.bind(this)}),
        a.exists ? el('button', {type: 'button', class: 'opensearch-revoke', textContent: "Remove my login",
          onclick: () => this.onOpenSearchRevoke()}) : null,
      ]),
      // An administrator of the whole organization also sees everyone's, to remove one - someone who
      // has left, say, since OpenSearch does not notice a change in who may read
      a.all && a.all.length ? el('section', {class: 'opensearch-all'}, [
        el('h3', {textContent: "Everyone's logins"}),
        el('table', {class: 'nodestates'}, a.all.map((u) => el('tr', {}, [
          el('td', {i8n: false, textContent: u}),
          el('td', {}, [el('button', {type: 'button', textContent: "Remove", onclick: () => this.onOpenSearchRevoke(u)})]),
        ]))),
      ]) : null,
    ]);
  }
  onOpenSearchMake() {
    const a = this.state.opensearch_access;
    if (a && a.exists && !window.confirm(getString("Replace the password?") + "\n\n" +
      getString("The Dashboards using the old one stops working until it is given the new one."))) return;
    POST(`/opensearch_access/${this.state.org}`, {}, (err, json) => {
      if (err) { this.message(err.message); return; }
      this.state.opensearch_new = json; // { username, password, index, hosts, config } - shown once
      this.getOpenSearchAccess();
      this.replaceElement("opensearch_new", this.openSearchNewDetails());
    });
  }
  onOpenSearchRevoke(username) {
    if (!window.confirm(getString("Remove the login?") + "\n\n" +
      getString("Dashboards using it stops being able to read this organization straight away."))) return;
    POST(`/opensearch_access/${this.state.org}/revoke`, username ? { username } : {}, (err) => {
      if (err) { this.message(err.message); return; }
      this.state.opensearch_new = null;
      this.getOpenSearchAccess();
      this.replaceElement("opensearch_new", this.openSearchNewDetails());
    });
  }
  openSearchNewDetails() {
    const n = this.state.opensearch_new;
    if (!n) return el('span', {});
    return el('div', {class: 'opensearch-new'}, [
      el('h4', {textContent: "Copy this now - it is not shown again"}),
      el('p', {textContent:
        "Put these lines in the configuration file of the OpenSearch Dashboards on your computer " +
        "(opensearch_dashboards.yml), then restart it. Nothing is asked for when you open it: the login " +
        "is in the file. The password is not kept anywhere you can read it, so if you lose this, " +
        "press the button below to make a new one and paste the lines in again."}),
      (() => {
        const pre = el('pre', {class: 'opensearch-config', i8n: false, textContent: n.config});
        return el('div', {}, [pre, this.copyButton(n.config, () => pre)]);
      })(),
    ]);
  }
  openSearchRestContent() {
    return el('div', {}, [
      this.refreshableHeading("OpenSearch Dashboards", this.getOpenSearchAccess),
      el('p', {textContent:
        "OpenSearch Dashboards is a program you run on your own computer to search and chart this " +
        "organization's readings, which this server keeps in OpenSearch. It needs a login, made here, " +
        "that is yours. It can read this organization's readings and nothing else, and the people of an " +
        "organization share its saved dashboards. It needs permission to read the whole organization; " +
        "if you can read only some projects, use the Grafana card instead."}),
      this.state.elements.opensearch_status = this.openSearchStatus(),
      this.state.elements.opensearch_new = this.openSearchNewDetails(),
    ]);
  }
  grafanaRestContent() {
    const org = this.state.org;
    return el('div', {}, [
      this.refreshableHeading("Grafana", this.getGrafanaTokens),
      el('p', {textContent:
        "Grafana can chart this organization's readings straight from the server - every reading ever " +
        "recorded, with nothing to export first. To set it up: install the Infinity plugin in Grafana, " +
        "make a token here, give Grafana the data source, then import the dashboard. A token is yours: " +
        "it lets one Grafana read what you can read in this organization, and stops working if your " +
        "access to it does."}),
      this.state.elements.grafana_list = this.grafanaList(),
      el('section', {}, [
        el('h3', {textContent: "Give a Grafana access"}),
        el('p', {textContent: "Name it for whoever or wherever it is, so it can be revoked on its own."}),
        el('div', {}, [
          this.state.elements.grafana_name = el('input', {i8n: false, type: 'text', size: 24, placeholder: 'my-grafana'}),
          el('button', {textContent: "Make a token", onclick: this.onGrafanaTokenAdd.bind(this)}),
        ]),
        this.state.elements.grafana_new = this.grafanaNewDetails(),
      ]),
      el('section', {}, [
        el('h3', {textContent: "The starter dashboard"}),
        el('p', {textContent:
          "A chart with a list of every topic to pick from. In Grafana choose Dashboards, New, Import, " +
          "upload this file, and pick the data source above when it asks."}),
        el('p', {}, [el('a', {class: 'grafana-dashboard-download',
          download: `frugaliot-${org}-dashboard.json`,
          href: `/grafana_token/${org}/dashboard?server=${encodeURIComponent(window.location.origin)}`,
          textContent: "Download the dashboard"})]),
      ]),
    ]);
  }
  onNodeReset(project, nodeid) {
    // Destructive and not obvious: forgetting a node that is running is safe (it notices its
    // credential being refused and enrols again) but it does cost that node a few minutes offline.
    // Worth asking, unlike the OTA deletes beside it where the file can simply be uploaded again.
    if (!window.confirm(
      getStringWith("Forget %s?", `${project}/${nodeid}`) + "\n\n" +
      getString("It will be issued a new broker credential the next time it asks. A node that is " +
        "running will be offline for a minute or two while it notices; a node whose filesystem " +
        "was erased needs this before it can rejoin at all."))) return;
    POST(`/node_reset/${this.state.org}`, { project, nodeid }, (err, json) => {
      this.message(err ? err.message : (json && json.message) || "Forgotten");
      this.getEnrolledNodes();
    });
  }
  /*
   * What each state means, what clicking it does next, and how it reads.
   *
   * A node id cannot be discovered from the server, so a node that keeps asking and being refused
   * is how an admin learns it exists - which is why "failed" is a state here rather than an error
   * somewhere in a log. Those rows are untrusted: anyone can make an id appear by attempting
   * enrolment, so the row shows when it asked and from where, for the admin to recognise.
   */
  nodeStates() {
    return {
      enrolled: { label: "Yes",              next: 'denied',   hint: "Has its own broker credential. Click to deny it." },
      // "Failed" alone read as a status rather than a control, so the one action this card exists to
      // offer - approving a node that cannot prove anything - was not findable by someone looking
      // for it. The label says what clicking does.
      failed:   { label: "Failed - approve", next: 'approved', hint: "Asked and was refused. Click to let it enrol." },
      approved: { label: "Approved",         next: 'denied',   hint: "Its next request will be accepted. Click to deny it." },
      denied:   { label: "Denied",           next: 'cleared',  hint: "Stopped, and its credential removed. Click to clear." },
      // Known only from asking for firmware: it connects with a shared login, so there is nothing to
      // approve or deny. It enrols by itself once it runs firmware that has an enrolment secret.
      unenrolled: { label: "No - shared login", next: null,   hint: "Updates its firmware here, but has no broker credential of its own." },
    };
  }
  /*
   * The node's last firmware update, from the server's node_ota table (lib/ota-status.js there).
   * "Too big" is the one needing a person: the node's flash was partitioned for smaller images, and
   * only a USB flash with a larger partition table fixes it - OTA cannot change it.
   */
  nodeOta(n) {
    const when = (t) => (t ? this.formatLastSeen(new Date(t).toISOString()) : ''); // Local time, as the rest of the page
    const updated = n.ota_updated_at ? ` - ${getString("updated")} ${when(n.ota_updated_at)}` : '';
    const texts = {
      current: `${getString("up to date")}${updated}`,
      sent:    `${getString("sent")} ${when(n.ota_changed_at)}${updated}`,
      too_big: `${getString("TOO BIG")}: ${n.ota_size} > ${n.ota_free} - ${getString("reflash by USB")}`,
    };
    return n.ota_result ? (texts[n.ota_result] || n.ota_result) : '';
  }
  /*
   * Why the server turned a node away, in words rather than the wire code.
   *
   * Worth the table: the codes are deliberately vague to the NODE (so that probing an organization
   * name learns nothing), but an administrator looking at their own organization needs the
   * difference - "wrong secret" and "project not registered" have completely different fixes, and
   * neither is fixed by approving the node.
   */
  nodeAskReasons() {
    return {
      refused:            "enrolment secret wrong or missing",
      no_such_project:    "project is not registered here",
      bad_request:        "malformed org, project or node id",
      needs_reset:        "already enrolled, cannot prove it",
      denied:             "denied here",
      rate_limited:       "asking too often",
      broker_unavailable: "broker was unavailable",
    };
  }
  onNodeState(project, nodeid, state) {
    if (state === 'denied' && !window.confirm(
      getStringWith("Deny %s?", nodeid) + "\n\n" +
      getString("Its broker account is deleted, so it stops being able to publish or subscribe, " +
        "and it cannot enrol again until you clear this. Use it for a node sending bad readings."))) return;
    POST(`/node_state/${this.state.org}`, {project, nodeid, state}, (err, json) => {
      this.message(err ? err.message : (json && json.message) || getString("Done"), false);
      this.getEnrolledNodes();
    });
  }
  enrolledNodesList() {
    const nodes = this.state.enrolled_nodes;
    if (!nodes || !nodes.length) {
      return el('p', {textContent:
        "No nodes have enrolled yet, and none have asked and been rejected."});
    }
    const states = this.nodeStates();
    return el('table', {class: 'nodestates'}, [
      el('tr', {}, [
        el('th', {textContent: "Project"}), el('th', {textContent: "Node"}),
        el('th', {textContent: "Enrolled"}), el('th', {textContent: "Last asked"}),
        el('th', {textContent: "Firmware"}), el('th', {textContent: "Forget"}),
      ]),
      ...nodes.map((n) => {
        const st = states[n.state] || states.failed;
        return el('tr', {}, [
          el('td', {i8n: false, textContent: n.project || ''}),
          el('td', {i8n: false, textContent: `${n.nodeid}${n.lora ? ' (LoRa)' : ''}`}),
          el('td', {}, [
            st.next
              ? el('span', {class: 'pseudolink', title: st.hint, textContent: st.label,
                  onclick: this.onNodeState.bind(this, n.project, n.nodeid, st.next)})
              : el('span', {title: st.hint, textContent: st.label}),
          ]),
          // Untrusted, and shown as such: an address and a time for the admin to recognise. The
          // reason is here too - without it every refusal looks the same, and the ones an admin can
          // do something about (a project that is not registered, a node id that is not a node id)
          // are indistinguishable from the one that approving fixes.
          el('td', {i8n: false, textContent: n.asked_at
            ? `${this.formatLastSeen(new Date(n.asked_at).toISOString())} from ${n.asked_from || '?'}` +
              `${n.asked_count > 1 ? ` (${n.asked_count}x)` : ''}` +
              `${n.asked_reason ? ` - ${this.nodeAskReasons()[n.asked_reason] || n.asked_reason}` : ''}`
            : (n.enrolled_at ? this.formatLastSeen(new Date(n.enrolled_at).toISOString()).slice(0, 10) : '')}),
          el('td', {i8n: false, textContent: this.nodeOta(n),
            class: (n.ota_result === 'too_big') ? 'warning' : ''}),
          el('td', {}, [
            (n.enrolled_at || n.ota_result)
              ? el('span', {class: 'pseudolink', textContent: ' 🗑 ',
                  title: "Forget this node, so it is issued a new credential",
                  onclick: this.onNodeReset.bind(this, n.project, n.nodeid)})
              : el('span', {}),
          ]),
        ]);
      }),
    ]);
  }
  getPeopleList(cb = () => {}) {
    if (this.state.org) {
      this.getOrChangeAdminPeople(`/people_list/${this.state.org}`, cb);
    } else {
      cb();
    }
  }
  // Fetch projects and display
  getOrChangeAdminProjects(url, cb = () => {}) {
    GET(url, {}, (err, json) => {
      cb();
      if (err) {
        this.message(err.message);
        return;
      } else { // got projects
        this.state.projects_list = json; // [{id, name}]
        this.replaceElement("projects_display_list", this.projectsDisplayList());
      }
    });
  }
  getProjectsList(cb = () => {}) {
    if (this.state.org) {
      this.getOrChangeAdminProjects(`/projects_list/${this.state.org}`, cb);
    } else {
      cb();
    }
  }
  onPermissionsDelete(val, ev) {
    console.log(ev,val);
    this.getOrChangeAdminPeople(`/permissions_delete/${val}`);
  }
  onPublishMessage(ev) {
    const topic = this.state.elements.msg_topic.value;
    const value = this.state.elements.msg_value.value;
    const retain = this.state.elements.msg_retain.checked;
    const qos = parseInt(this.state.elements.msg_qos.value);

    if (!topic || !value) {
      this.message("Topic and Value are required");
      return;
    }
    if (!mqtt_client) { // Not connected until an organization is chosen, as its credentials are needed
      this.message("Choose an organization first, so there is a broker connection to publish on");
      return;
    }

    mqtt_client.publish(topic, value, {retain: retain, qos: qos});
    this.message(`${getString('Published to ')}${topic}`, false);

    // Clear the form
    this.state.elements.msg_topic.value = '';
    this.state.elements.msg_value.value = '';
    this.state.elements.msg_retain.checked = false;
    this.state.elements.msg_qos.value = '0';
  }
  peoplePermList() {
    return ((!this.state.people_list) || (!this.state.people_list.peopleperms) || (this.state.people_list.peopleperms.length === 0)) ?
      el('p', {textContent: "Nobody added for this organization yet."}) :
      el('p', {}, this.state.people_list.peopleperms.map(f => [
          el('span', {class: 'pseudolink', textContent: ' 🗑 ', onclick: this.onPermissionsDelete.bind(this,`${this.state.org}?id=${f.id}&capability=${f.capability}`)}),
          `${f.name}: ${f.capability}`,
          el('br', {}),
        ])
      );
  }
  peopleList() {
    let EL = el('form', {action: `/add_permission/${this.state.org}`, method: "post"}, [
      el('input', {id: "url3", name: "url", type: "hidden", value: `/dashboard/`}),
      el('input', {id: "lang", name: "lang", type: "hidden", value: language}),
      // dropdown for name and for permissions
      el('div', {class: 'dropdownsadmin'}, [
        //el('label', {for: 'projects', textContent: "Project"}),
        el('select', {id: 'id', name: 'id'}, [
          el('option', {value: -1, textContent: "Not selected", selected: !this.state.value}),

          ((this.state.people_list) && (this.state.people_list.people) && (this.state.people_list.people.length > 0)) &&
          this.state.people_list.people.map(x =>
            el('option', {value: x.id, textContent: x.name, selected: false, i8n: false})
          )
        ]),
        el('select', {id: 'capability', name: 'capability'}, [
          el('option', {value: "", textContent: "Not selected", selected: !this.state.value}),
          // OTAFLASH is separate from OTAUPDATE and neither implies the other: flashing needs the
          // device in your hand, where pushing an OTA binary reaches every device at once.
          // MCP lets the person's own AI assistant query what they may READ - it adds nothing without READ.
          ["READ","WRITE","OTAUPDATE","OTAFLASH","MCP","ADMIN"].map(x =>
            el('option', {value: x, textContent: x, selected: false, i8n: false})
          )
        ]),
        el('button', {class: "submit", type: "submit", textContent: 'Add'}),
      ]),
    ]);
    EL.addEventListener('submit', (e) => {
      e.preventDefault();
      const urlparms =  new URLSearchParams(new FormData(this.state.elements.people_list)).toString();
      this.getOrChangeAdminPeople(`/add_permission/${this.state.org}?${urlparms}`);
    });
    return EL;
  }
  projectsDisplayList() {
    return ((!this.state.projects_list) || (this.state.projects_list.length === 0)) ?
      el('p', {textContent: "No projects added for this organization yet."}) :
      el('p', {}, this.state.projects_list.map(p => [
          `${p.id}: ${p.name}`,
          // The server allows it only to an administrator of the whole organization
          hasOrganizationCapability(this.state.org, 'ADMIN')
            ? el('span', {class: 'pseudolink', textContent: ' 🗑 ', title: "Delete this project",
                onclick: this.onProjectDelete.bind(this, p.id)})
            : null,
          el('br', {}),
        ])
      );
  }
  // Typed, not OK'd: it deletes every node in the project. Readings are kept.
  onProjectDelete(project) {
    const typed = window.prompt(getStringWith("Delete %s and all its nodes? Type its id to confirm.", project));
    if (typed === null) return;
    if (typed.trim() !== project) { this.message("Not deleted - the id did not match"); return; }
    POST(`/project_delete/${this.state.org}`, {project}, (err, json) => {
      if (!err && project === this.getAttribute('project')) {
        // The page is showing the project that has gone, so start again at the organization
        window.alert(json.message);
        const lang = new URL(window.location.href).searchParams.get('lang');
        window.location.assign(window.location.pathname + (lang ? `?lang=${encodeURIComponent(lang)}` : ''));
        return;
      }
      this.message(err ? err.message : json.message, false);
      this.getProjectsList();
      GET("/config.json", {}, (cerr, config) => { if (!cerr) configSet(config); });
    });
  }
  projectsAddForm() {
    let EL = el('form', {}, [
      el('div', {class: 'dropdownsadmin'}, [
        el('label', {for: 'project_id', textContent: "Project ID"}),
        el('input', {id: 'project_id', name: 'id', type: 'text', placeholder: 'id', required: true,
          pattern: '[a-z0-9]+', title: "Lower-case letters and numbers only, no spaces or punctuation"}),
        el('label', {for: 'project_name', textContent: "Project Name"}),
        el('input', {id: 'project_name', name: 'name', type: 'text', placeholder: 'Name', required: true}),
        el('button', {class: "submit", type: "submit", textContent: 'Add'}),
      ]),
    ]);
    EL.addEventListener('submit', (e) => {
      e.preventDefault();
      const urlparms = new URLSearchParams(new FormData(EL)).toString();
      this.getOrChangeAdminProjects(`/add_project/${this.state.org}?${urlparms}`);
      EL.reset();
    });
    return EL;
  }
  // Fetch all registered Farm-Platforms, and display. Not org-scoped - a platform is a many-to-many
  // relationship with orgs/projects, recorded per-mapping in api_farms (see getFarmsList).
  getPlatformsList(cb = () => {}) {
    if (this.state.org) {
      GET(`/api/platforms/list`, {}, (err, json) => {
        cb();
        if (err) {
          this.message(err.message);
          return;
        }
        this.state.platforms_list = json;
        // Keep the current selection if still present, default to the only platform if there's exactly one,
        // otherwise leave unselected so the admin has to choose.
        if (!json.some(p => p.id === this.state.selected_platform_id)) {
          this.state.selected_platform_id = json.length === 1 ? json[0].id : null;
        }
        this.replaceElement("platforms_list_display", this.platformsListDisplay());
        this.replaceElement("add_farm", this.collapsibleArea('add_farm', "Add Farm", this.farmRegisterForm));
      });
    } else {
      cb();
    }
  }
  onPlatformSelect(ev) {
    this.state.selected_platform_id = parseInt(ev.target.value, 10);
  }
  platformLabel(p) {
    return `${p.name} — user: ${p.user}` + (p.base_url ? ` — ${p.base_url}` : '');
  }
  platformsListDisplay() {
    const platforms = this.state.platforms_list || [];
    if (platforms.length === 0) {
      return el('p', {textContent: "No platforms registered yet."});
    }
    if (platforms.length === 1) {
      return el('p', {textContent: this.platformLabel(platforms[0]), i8n: false});
    }
    return el('select', {id: 'platforms_select', onchange: this.onPlatformSelect.bind(this)}, [
      platforms.map(p =>
        el('option', {value: p.id, textContent: this.platformLabel(p), selected: p.id === this.state.selected_platform_id, i8n: false}))
    ]);
  }
  postPlatformRegister(body, formEl) {
    POST('/api/platforms/register', body, (err, json) => {
      if (err) {
        this.message(err.message);
        return;
      }
      this.message("Platform registered");
      formEl.reset();
      this.getPlatformsList();
    });
  }
  platformRegisterForm() {
    let EL = el('form', {}, [
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'platform_name', textContent: "Platform Name *"}),
        this.state.elements.platform_name = el('input', {id: 'platform_name', name: 'name', type: 'text', placeholder: 'e.g. LiteFarm', required: true}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'platform_user', textContent: "Frugal-IoT Username *"}),
        this.state.elements.platform_user = el('input', {id: 'platform_user', name: 'user', type: 'text', required: true}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'platform_base_url', textContent: "Base URL"}),
        this.state.elements.platform_base_url = el('input', {id: 'platform_base_url', name: 'base_url', type: 'url', placeholder: 'https://...'}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'platform_auth_token', textContent: "Auth Token"}),
        this.state.elements.platform_auth_token = el('input', {id: 'platform_auth_token', name: 'auth_token', type: 'text'}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'platform_cookie_name', textContent: "Cookie Name"}),
        this.state.elements.platform_cookie_name = el('input', {id: 'platform_cookie_name', name: 'cookie_name', type: 'text'}),
      ]),
      el('button', {class: 'submit', type: 'submit', textContent: 'Register Platform'}),
    ]);
    EL.addEventListener('submit', (e) => {
      e.preventDefault();
      this.postPlatformRegister({
        name: this.state.elements.platform_name.value,
        user: this.state.elements.platform_user.value,
        base_url: this.state.elements.platform_base_url.value || undefined,
        auth_token: this.state.elements.platform_auth_token.value || undefined,
        cookie_name: this.state.elements.platform_cookie_name.value || undefined,
      }, EL);
    });
    return el('div', {}, [el('h3', {textContent: "Register Platform"}), EL]);
  }
  // Fetch farm-to-project mappings registered for the selected organization, and display
  getFarmsList(cb = () => {}) {
    if (this.state.org) {
      GET(`/api/farms/list?org=${encodeURIComponent(this.state.org)}`, {}, (err, json) => {
        cb();
        if (err) {
          this.message(err.message);
          return;
        }
        this.state.farms_list = json;
        if (!json.some(f => f.id === this.state.selected_farm_id)) {
          this.state.selected_farm_id = json.length ? json[0].id : null;
        }
        this.state.selected_farm_node = null;
        this.replaceElement("farms_list_display", this.farmsListDisplay());
        this.getFarmNodesList();
        this.replaceElement("farm_node_actions", this.farmNodeActions());
        this.getDeviceActionSchema();
      });
    } else {
      cb();
    }
  }
  onFarmSelect(ev) {
    this.state.selected_farm_id = parseInt(ev.target.value, 10);
    this.state.selected_farm_node = null;
    this.getFarmNodesList();
    this.replaceElement("farm_node_actions", this.farmNodeActions());
    this.getDeviceActionSchema();
  }
  farmLabel(f) {
    return `${f.farm_id} → ${f.org}/${f.project}`;
  }
  farmsListDisplay() {
    const farms = this.state.farms_list || [];
    if (farms.length === 0) {
      return el('p', {textContent: "No farms registered for this organization yet."});
    }
    if (farms.length === 1) {
      return el('p', {textContent: this.farmLabel(farms[0]), i8n: false});
    }
    return el('select', {id: 'farms_select', onchange: this.onFarmSelect.bind(this)}, [
      farms.map(f =>
        el('option', {value: f.id, textContent: this.farmLabel(f), selected: f.id === this.state.selected_farm_id, i8n: false}))
    ]);
  }
  postFarmRegister(body, formEl) {
    POST('/api/farms/register', body, (err, json) => {
      if (err) {
        this.message(err.message);
        return;
      }
      this.message("Farm registered");
      formEl.reset();
      this.getFarmsList();
    });
  }
  farmRegisterForm() {
    const platforms = this.state.platforms_list || [];
    if (platforms.length === 0) {
      return el('div', {}, [el('h3', {textContent: "Register Farm"}), el('p', {textContent: "Register a platform above before adding a farm."})]);
    }
    let EL = el('form', {}, [
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_platform_id', textContent: "Platform *"}),
        this.state.elements.farm_platform_id = el('select', {id: 'farm_platform_id', name: 'platform_id', required: true}, [
          platforms.map(p => el('option', {value: p.id, textContent: this.platformLabel(p), i8n: false}))
        ]),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_farm_id', textContent: "Farm ID *"}),
        this.state.elements.farm_farm_id = el('input', {id: 'farm_farm_id', name: 'farm_id', type: 'text', required: true}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_org', textContent: "Organization"}),
        el('input', {id: 'farm_org', type: 'text', value: this.state.org, disabled: true, i8n: false}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_project', textContent: "Project ID *"}),
        this.state.elements.farm_project = el('input', {id: 'farm_project', name: 'project', type: 'text', placeholder: 'id', required: true,
          pattern: '[a-z0-9]+', title: "Lower-case letters and numbers only, no spaces or punctuation"}),
      ]),
      el('button', {class: 'submit', type: 'submit', textContent: 'Register Farm'}),
    ]);
    EL.addEventListener('submit', (e) => {
      e.preventDefault();
      this.postFarmRegister({
        platform_id: parseInt(this.state.elements.farm_platform_id.value, 10),
        'farm-platform-farm-id': this.state.elements.farm_farm_id.value,
        'device-platform-farm-id': `${this.state.org}/${this.state.elements.farm_project.value}`,
      }, EL);
    });
    return el('div', {}, [el('h3', {textContent: "Register Farm"}), EL]);
  }
  // A "farm" is identified by (platform_id, farm_id) - api_farms can have more than one row for the
  // same farm when it maps to more than one Frugal-IoT project, so gather every project mapped to
  // whichever row is currently selected, not just that one row's project.
  selectedFarmProjectIds() {
    const farms = this.state.farms_list || [];
    const selected = farms.find(f => f.id === this.state.selected_farm_id);
    if (!selected) { return []; }
    return farms
      .filter(f => (f.platform_id === selected.platform_id) && (f.farm_id === selected.farm_id))
      .map(f => f.project);
  }
  // Fetch the selected farm's nodes via GET /api/devices/list (API.md 6.7) rather than reading
  // server_config locally - this is the API tab, so it should exercise the same API a real
  // Farm-Platform would use. A farm can map to more than one project, so one request per project id,
  // joined into a single row set once all have replied.
  getFarmNodesList(cb = () => {}) {
    const org = this.state.org;
    const projectIds = this.selectedFarmProjectIds();
    if (!org || projectIds.length === 0) {
      this.state.farm_nodes_list = [];
      this.replaceElement("farm_nodes_table", this.farmNodesTable());
      cb();
      return;
    }
    let remaining = projectIds.length;
    let allNodes = [];
    projectIds.forEach(projectId => {
      const devicePlatformFarmId = `${org}/${projectId}`;
      GET(`/api/devices/list?device-platform-farm-id=${encodeURIComponent(devicePlatformFarmId)}`, {}, (err, json) => {
        if (err) {
          this.message(err.message);
        } else {
          json.forEach(device => {
            allNodes.push({
              projectId,
              nodeId: device.id.split('/').slice(2).join('/'),
              name: device.title || "",
              description: device.description || "",
              lastSeen: this.formatLastSeen(device.lastSeen ? device.lastSeen * 1000 : null),
              neverSeen: !device.lastSeen,
              otakey: device.otaKey || ""
            });
          });
        }
        if (--remaining === 0) {
          cb();
          this.state.farm_nodes_list = allNodes;
          this.replaceElement("farm_nodes_table", this.farmNodesTable());
        }
      });
    });
  }
  onFarmNodeSelect(projectId, nodeId) {
    this.state.selected_farm_node = `${projectId}/${nodeId}`;
    this.replaceElement("farm_node_actions", this.farmNodeActions());
    this.getDeviceActionSchema();
  }
  // Fully qualified device id (org/project/node) for whichever node is currently selected in the farm's
  // nodes table, or null if none is selected.
  selectedFarmNodeDevice() {
    if (!this.state.selected_farm_node) { return null; }
    return `${this.state.org}/${this.state.selected_farm_node}`;
  }
  onFarmNodeSchema() {
    const device = this.selectedFarmNodeDevice();
    if (!device) { return; }
    window.open(`/api/devices/schema?device=${encodeURIComponent(device)}`, '_blank');
  }
  onFarmNodeData(e) {
    e.preventDefault();
    const device = this.selectedFarmNodeDevice();
    if (!device) { return; }
    // datetime-local values omit seconds (YYYY-MM-DDTHH:mm) - parseTimestamp on the server requires them.
    const withSeconds = (v) => v && (v.length === 16 ? `${v}:00` : v);
    const from = withSeconds(this.state.elements.farm_node_from.value);
    if (!from) {
      // No date range given - show current values instead (API.md 6.6.5.2, property omitted).
      window.open(`/api/devices/property?deviceId=${encodeURIComponent(device)}`, '_blank');
      return;
    }
    const to = withSeconds(this.state.elements.farm_node_to.value);
    let url = `/api/data?device=${encodeURIComponent(device)}&from=${encodeURIComponent(from)}`;
    if (to) { url += `&to=${encodeURIComponent(to)}`; }
    window.open(url, '_blank');
  }
  // Actions for whichever node is currently selected in "Nodes in Farm": fetch its schema, or its data
  // over a date range (or, with no From date, its current property values) - all open the raw JSON
  // response in a new window/tab.
  farmNodeActions() {
    if (!this.state.selected_farm_node) {
      return el('p', {textContent: "Select a node above to see actions."});
    }
    let EL = el('form', {}, [
      el('button', {class: 'submit', type: 'button', textContent: 'Schema', onclick: this.onFarmNodeSchema.bind(this)}),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_node_from', textContent: "From"}),
        this.state.elements.farm_node_from = el('input', {id: 'farm_node_from', type: 'datetime-local'}),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'farm_node_to', textContent: "To"}),
        this.state.elements.farm_node_to = el('input', {id: 'farm_node_to', type: 'datetime-local'}),
      ]),
      el('button', {class: 'submit', type: 'submit', textContent: 'Data'}),
    ]);
    EL.addEventListener('submit', this.onFarmNodeData.bind(this));
    return EL;
  }
  // Fetch the selected node's Device Schema so the Action section can list its actions - triggered
  // whenever the selected node changes.
  getDeviceActionSchema(cb = () => {}) {
    const device = this.selectedFarmNodeDevice();
    this.state.device_schema = null;
    this.state.selected_action = null;
    if (!device) {
      this.replaceElement("action_section", this.actionSection());
      cb();
      return;
    }
    GET(`/api/devices/schema?device=${encodeURIComponent(device)}`, {}, (err, json) => {
      cb();
      if (err) {
        this.message(err.message);
        return;
      }
      this.state.device_schema = json;
      this.replaceElement("action_section", this.actionSection());
    });
  }
  // Everything the Action section can invoke: genuine actions, plus properties that are also writable
  // (per the schema's own writeproperty op) - a read-write field doesn't get a separate action entry,
  // it's modelled as one property with both ops (see frugal-iot-logger's getDeviceSchema). Each entry
  // normalizes the bits that differ between an action's "input" and a property's own schema fields.
  controllableFields() {
    const schema = this.state.device_schema || {};
    const actions = Object.entries(schema.actions || {}).map(([key, def]) => ({
      key,
      kind: 'action',
      label: def.description || def.title || key,
      dataSchema: def.input || {},
      href: def.forms && def.forms[0] && def.forms[0].href
    }));
    const writableProperties = Object.entries(schema.properties || {})
      .filter(([, def]) => (def.forms || []).some(f => (f.op || []).includes('writeproperty')))
      .map(([key, def]) => ({
        key,
        kind: 'property',
        label: def.description || def.title || key,
        dataSchema: def,
        href: def.forms && def.forms[0] && def.forms[0].href
      }));
    return [...actions, ...writableProperties];
  }
  onActionSelect(ev) {
    this.state.selected_action = ev.target.value;
    this.replaceElement("action_value", this.actionValueField());
  }
  actionDropdown() {
    const fields = this.controllableFields();
    if (!this.state.selected_action || !fields.some(f => f.key === this.state.selected_action)) {
      this.state.selected_action = fields.length ? fields[0].key : null;
    }
    return el('select', {id: 'action_select', onchange: this.onActionSelect.bind(this)}, [
      fields.map(f =>
        el('option', {value: f.key, textContent: f.label, selected: f.key === this.state.selected_action, i8n: false}))
    ]);
  }
  // The Value field's type/constraints follow the selected field's DataSchema (API.md Annex A.2/A.3):
  // boolean -> toggle, number/integer -> number box constrained to minimum/maximum, anything else -> text.
  actionValueField() {
    const field = this.controllableFields().find(f => f.key === this.state.selected_action);
    const dataSchema = (field && field.dataSchema) || {};
    let input;
    if (dataSchema.type === 'boolean') {
      input = el('input', {id: 'action_value', type: 'checkbox'});
    } else if (dataSchema.type === 'number' || dataSchema.type === 'integer') {
      input = el('input', {id: 'action_value', type: 'number',
        min: dataSchema.minimum, max: dataSchema.maximum, step: dataSchema.type === 'integer' ? 1 : 'any'});
    } else {
      input = el('input', {id: 'action_value', type: 'text'});
    }
    return input;
  }
  onActionSend() {
    const device = this.selectedFarmNodeDevice();
    const field = this.controllableFields().find(f => f.key === this.state.selected_action);
    if (!device || !field) { return; }
    if (!field.href) {
      this.message("This field has no invocation URL (forms[0].href) in its schema");
      return;
    }
    const valueField = this.state.elements.action_value;
    let value;
    if (field.dataSchema.type === 'boolean') {
      value = valueField.checked ? 1 : 0;
    } else if (field.dataSchema.type === 'number' || field.dataSchema.type === 'integer') {
      value = Number(valueField.value);
    } else {
      value = valueField.value;
    }
    if (field.kind === 'action') {
      // The schema's href is a WoT Form - it can only express a URL, not a JSON body - so invoke via
      // GET /devices/action (API.md Section 6.6.2.1), appending "value" as a query param. href already
      // carries deviceId/action, matching what GET /devices/action reads.
      GET(`${field.href}&value=${encodeURIComponent(value)}`, {}, (err, json) => {
        if (err) {
          this.message(err.message);
          return;
        }
        this.message(getStringWith("Action %s sent", field.key), false);
      });
    } else {
      // Property forms.href already carries deviceId/property (also used for GET-to-read) - PUT the
      // new value as a JSON body, there being no standard WoT convention for a writeproperty body.
      PUT(field.href, {value}, (err, json) => {
        if (err) {
          this.message(err.message);
          return;
        }
        this.message(`${getString("Property")} ${field.key} ${getString("set")}`, false);
      });
    }
  }
  // "Action" section - lets the admin invoke any action, or set any writable property, from the
  // selected node's Device Schema.
  actionSection() {
    if (!this.state.selected_farm_node) {
      return el('p', {textContent: "Select a node above to send an action."});
    }
    if (!this.state.device_schema) {
      return el('p', {textContent: "Loading schema..."});
    }
    if (this.controllableFields().length === 0) {
      return el('p', {textContent: "This node has no actions or writable properties in its schema."});
    }
    let EL = el('form', {}, [
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'action_select', textContent: "Action *"}),
        this.state.elements.action_select = this.actionDropdown(),
      ]),
      el('div', {class: 'formgroup'}, [
        el('label', {for: 'action_value', textContent: "Value *"}),
        this.state.elements.action_value = this.actionValueField(),
      ]),
      el('button', {class: 'submit', type: 'submit', textContent: 'Send'}),
    ]);
    EL.addEventListener('submit', (e) => { e.preventDefault(); this.onActionSend(); });
    return EL;
  }
  // Nodes for the selected farm's project(s) - same fields/UI as the Nodes tab (via nodesTableFor),
  // fetched from GET /api/devices/list by getFarmNodesList() rather than read locally, since this is
  // the API tab and should exercise the real Farm-Platform-facing API.
  farmNodesTable() {
    if (!this.state.selected_farm_id) {
      return el('p', {textContent: "Select a farm above to see its nodes."});
    }
    return this.nodesTableFor(
      'farm_nodes_table',
      () => this.state.farm_nodes_list || [],
      "No nodes found for this farm's project(s).",
      {
        label: "Select",
        cell: (node) => {
          const key = `${node.projectId}/${node.nodeId}`;
          return el('td', {}, [
            el('input', {type: 'radio', name: 'farm_node_select', value: key,
              checked: this.state.selected_farm_node === key,
              onchange: this.onFarmNodeSelect.bind(this, node.projectId, node.nodeId)}),
          ]);
        }
      }
    );
  }
  replaceElement(name, newElement) {
    if (this.state.elements[name]) {
      let oldEl = this.state.elements[name];
      oldEl.replaceWith(this.state.elements[name] = newElement);
    }
    return this.state.elements[name];
  }
  // Each of these lists is the result of one fetch made when the card opened - nothing pushes a
  // change, so the heading carries the way to ask again.
  // refreshFn is given a callback for when its reply has arrived, which is what stops the spin.
  refreshableHeading(title, refreshFn) {
    const iconEl = el('span', {class: 'pseudolink refresh', title: "Refresh",
      textContent: '\u27f3', onclick: () => {
        if (iconEl.classList.contains('busy')) return;
        iconEl.classList.add('busy');
        refreshFn.call(this, () => iconEl.classList.remove('busy'));
      }});
    return el('h3', {}, [el('span', {textContent: title}), iconEl]);
  }
  // The organization's nodes are read out of server_config, so refreshing this table means fetching
  // /config.json again rather than re-rendering what is already here.
  refreshNodesTable(cb = () => {}) {
    GET("/config.json", {}, (err, json) => {
      cb();
      if (err) { this.message(err.message); return; }
      configSet(json);
      this.replaceElement("nodes_table", this.nodesTable());
    });
  }
  setOrganization(org) {
    this.state.org =  org;
    this.state.selected_platform_id = null;
    this.state.selected_farm_id = null;
    // Reset sort order for every nodes table back to the default before rebuilding them below.
    this.state.nodesSort = {nodes_table: {field: 'projectId', asc: true}, farm_nodes_table: {field: 'projectId', asc: true}};
    // Clear out data fetched for the previous organization so a not-yet-visited tab shows an empty/
    // loading state rather than briefly showing the previous organization's data.
    this.state.ota_files = [];
    this.state.people_list = [];
    this.state.projects_list = [];
    this.state.forwarders = null;
    this.state.forwarder_form = null;
    if (this.state.backfill) { clearTimeout(this.state.backfill.timer); this.state.backfill = null; }
    this.state.grafana_tokens = [];
    this.state.grafana_new = null;
    this.state.opensearch_access = null;
    this.state.opensearch_new = null;
    this.state.platforms_list = [];
    this.state.farms_list = [];
    this.state.farm_nodes_list = [];
    // Rebuild the gated content of each tab first, since it re-creates the elements (e.g. ota_files,
    // people_perms_list, platforms_list_display) that loadSectionData() below then asynchronously replaces.
    this.adminSections().forEach((section) => this.replaceElement(section.rest, this.gatedContent(section)));
    // Which tabs do their own network fetch, and so need one again for a new organization. Only
    // Dashboard does not (mqtt-wrapper handles it). "Nodes" is in the list because it now fetches
    // the enrolled-node list as well as reading server_config:
    this.state.sectionsNeedingLoad = new Set(['OTA', 'Admin', 'Projects', 'Nodes', 'Bridges', 'Forwarders', 'Grafana', 'AI assistants', 'OpenSearch', 'API']);
    this.loadSectionIfNeeded(this.state.activeSectionTitle);
    // Only a card created without an organization has a dropdown of its own; replaceElement does
    // nothing for an element this rendering never made. Fine too if this.state.org is undefined.
    this.adminSections().forEach((section) =>
      this.replaceElement(section.dropdown, this.orgDropdown(this.state.org, this[section.orgs], `${section.key}organizations`)));
  }
  setDefaultOrganization() {
    let org = this.state.org;
    // An organization given explicitly - a card on the project back passes the one being viewed -
    // is not a default to be guessed over
    if (!org) {
      if ((this.otaOrgs.length === 1) && (this.adminOrgs.length <= 1)) {
        org = this.otaOrgs[0][0];
      } else if ((this.adminOrgs.length === 1) && (this.otaOrgs.length <= 1)) {
        org = this.adminOrgs[0][0];
      }
    }
    this.setOrganization(org);
  }
  onOrganization(e) {
    this.setOrganization(e.target.value);
  }
  loadSectionIfNeeded(title) {
    if (!this.state.sectionsNeedingLoad.has(title)) { return; }
    this.state.sectionsNeedingLoad.delete(title);
    this.loadSectionData(title);
  }
  // OTA/Admin/Projects/Nodes/API each have their own server round trip; Dashboard needs nothing.
  loadSectionData(title) {
    if (title === 'OTA') {
      this.getOtaFiles();
    } else if (title === 'Admin') {
      this.getPeopleList();
    } else if (title === 'Projects') {
      this.getProjectsList();
    } else if (title === 'Nodes') {
      this.getEnrolledNodes();
    } else if (title === 'Bridges') {
      this.getBridges();
    } else if (title === 'Forwarders') {
      this.getForwarders();
    } else if (title === 'Grafana') {
      this.getGrafanaTokens();
    } else if (title === 'AI assistants') {
      this.getMcpTokens();
    } else if (title === 'OpenSearch') {
      this.getOpenSearchAccess();
    } else if (title === 'API') {
      this.getPlatformsList();
      this.getFarmsList();
    }
  }
   onFile(e) {
     //TODO-14 do some sanity check on the files. See https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/file
   }

   formatLastSeen(dateString) {
     // Format ISO date string to local timezone in format: 2026-04-27 10:34
     if (!dateString || dateString === getString("Never seen")) {
       return getString("Never seen");
     }
     try {
       const date = new Date(dateString);
       // Use toLocaleString with options for YYYY-MM-DD HH:MM format
       return date.toLocaleString('sv-SE', {
         year: 'numeric',
         month: '2-digit',
         day: '2-digit',
         hour: '2-digit',
         minute: '2-digit',
         second: undefined,
         hour12: false
       }).replace(' ', ' ');
     } catch (e) {
       return dateString; // Return original if parsing fails
     }
   }

   // Flattens server_config's nodes-by-project data for one org into the row shape nodesTableFor() renders.
   nodesForOrg(org) {
     const projects = this.projectsOf(org);
     return this.nodesForProjects(org, Object.keys(projects));
   }
   // Same, but restricted to a specific set of project ids (e.g. those api_farms maps to a farm).
   nodesForProjects(org, projectIds) {
     const projects = this.projectsOf(org);
     let nodes = [];
     projectIds.forEach(projectId => {
       const project = projects[projectId];
       if (!project) { return; }
       Object.entries(project.nodes || {}).forEach(([nodeId, nodeData]) => {
         nodes.push({
           projectId,
           nodeId,
           name: nodeData["frugal_iot/name"] || "",
           description: nodeData["frugal_iot/description"] || "",
           lastSeen: this.formatLastSeen(nodeData.lastseen),
           neverSeen: !nodeData.lastseen,
           otakey: nodeData["ota/key"] || ""
         });
       });
     });
     return nodes;
   }

   nodesTable() {
     return this.nodesTableFor('nodes_table', () => this.nodesForOrg(this.state.org), "No nodes found for this organization", {
       label: "Delete",
       cell: (node) => el('td', {}, [
         el('span', {class: 'pseudolink', textContent: ' 🗑 ', title: "Delete this node",
           onclick: this.onNodeDelete.bind(this, node.projectId, node.nodeId)}),
       ]),
     });
   }
   // Its readings are kept; the server says what else it removed, kept, or could not reach
   onNodeDelete(project, nodeid) {
     if (!window.confirm(getStringWith("Delete %s?", `${project}/${nodeid}`) + "\n\n" +
       getString("If it is still running it will come back. To stop it for good, Deny it."))) return;
     POST(`/node_delete/${this.state.org}`, {project, nodeid}, (err, json) => {
       this.message(err ? err.message : json.message, false);
       this.refreshNodesTable();
       this.getEnrolledNodes();
     });
   }

   // Shared, sortable nodes table with an editable Project ID cell - used by both the Nodes tab
   // (nodesTable) and the API tab's "Nodes in Farm" list (farmNodesTable).
   // tableKey scopes both the sort state and the this.state.elements entry used to replace the table
   // in place; getNodes() returns the (unsorted) rows to display; extraColumn, if given, adds a leading
   // column (e.g. a selection radio) as {label, cell(node)}.
   nodesTableFor(tableKey, getNodes, emptyMessage, extraColumn) {
     if (!this.state.org) {
       return el('p', {textContent: "No organization selected"});
     }
     let allNodes = getNodes();
     if (allNodes.length === 0) {
       return el('p', {textContent: emptyMessage});
     }

     this.state.nodesSort = this.state.nodesSort || {};
     const sort = this.state.nodesSort[tableKey] || (this.state.nodesSort[tableKey] = {field: 'projectId', asc: true});

     allNodes.sort((a, b) => {
       let aVal = a[sort.field] || "";
       let bVal = b[sort.field] || "";

       if (typeof aVal === 'string') {
         aVal = aVal.toLowerCase();
         bVal = bVal.toLowerCase();
       }

       if (aVal < bVal) return sort.asc ? -1 : 1;
       if (aVal > bVal) return sort.asc ? 1 : -1;
       return 0;
     });

     const rerender = () => this.replaceElement(tableKey, this.nodesTableFor(tableKey, getNodes, emptyMessage, extraColumn));
     const onSort = (field) => {
       if (sort.field === field) { sort.asc = !sort.asc; } else { sort.field = field; sort.asc = true; }
       rerender();
     };

     const columns = [
       {label: "Project ID", field: 'projectId', cell: (node) => this.renderProjectIdCell(node, rerender)},
       {label: "Node ID", field: 'nodeId', cell: (node) => el('td', {textContent: node.nodeId, i8n: false})},
       {label: "Node Name", field: 'name', cell: (node) => el('td', {textContent: node.name, i8n: false})},
       {label: "Description", field: 'description', cell: (node) => el('td', {textContent: node.description, i8n: false})},
       // The server has kept last-seen times only since DELETE_PLAN.md R-1, so "never" means "not since then"
       {label: "Last Seen", field: 'lastSeen', cell: (node) => el('td', {textContent: node.lastSeen, i8n: false,
         ...(node.neverSeen ? {title: getString("Not since the server began recording it")} : {})})},
       {label: "OTA Key", field: 'otakey', cell: (node) => el('td', {textContent: node.otakey, i8n: false})},
     ];

     const headerCells = [
       extraColumn ? el('th', {textContent: extraColumn.label}) : null,
       columns.map(col =>
         el('th', {
           style: 'cursor: pointer; user-select: none; padding-inline-end: 10px;',
           title: 'Click to sort',
           onclick: () => onSort(col.field),
         }, [
           el('span', {textContent: col.label}),
           sort.field === col.field ? (sort.asc ? ' ↑' : ' ↓') : '',
         ])
       ),
     ];

     const tableRows = allNodes.map((node) => el('tr', {}, [
       extraColumn ? extraColumn.cell(node) : null,
       columns.map(col => col.cell(node)),
     ]));

     return el('table', {class: 'nodes-table', style: 'border-collapse: collapse; width: 100%;'}, [
       el('thead', {}, [
         el('tr', {}, headerCells)
       ]),
       el('tbody', {}, tableRows),
     ]);
   }

    projectsDropdownForNode(org, currentProjectId) {
      // Create dropdown for selecting a different project for a node
      if (!org) { return el('span', {textContent: "No organization"}); }
      return el('select', {name: 'project'}, [
        Object.entries(this.projectsOf(org))
          .map(([pid, p]) => [ pid, p.name ])
          .map(([pid, name]) =>
            el('option', {value: pid, textContent: `${pid}: ${name}`, selected: pid === currentProjectId}))
      ]);
    }

    onNodeProjectChange(nodeId, oldProjectId, selectElement, onChanged) {
      const newProjectId = selectElement.value;
      if (newProjectId === oldProjectId) {
        return; // No change
      }
      const org = this.state.org;
      const topic = `${org}/${oldProjectId}/${nodeId}/set/frugal_iot/project`;
      console.log(`Publishing ${topic} = ${newProjectId}`);
      // Not retained: a sleeping node still gets it, from its persistent session, when it wakes.
      mqtt_client.publish(topic, newProjectId, {retain: false, qos: 1});
      this.message(getStringWith("Asked %s to move", nodeId));
      this.watchNodeMove(org, nodeId, oldProjectId, newProjectId, onChanged);
      onChanged();
    }

    // The move is done when the node is heard at its new address - nothing else says so, because the
    // node restarts and enrols afresh there, and the server tidies the old address away only then.
    watchNodeMove(org, nodeId, fromProjectId, toProjectId, onChanged) {
      const moves = this.state.nodeMoves || (this.state.nodeMoves = {});
      if (moves[nodeId]) { mqtt_unsubscribe(moves[nodeId].watch); }
      const watch = `${org}/${toProjectId}/${nodeId}/#`;
      moves[nodeId] = {from: fromProjectId, to: toProjectId, watch};
      mqtt_subscribe(watch, (topic, message, retained) => {
        // A retained message is the broker's memory of an earlier stay in that project, not this node
        if (retained || moves[nodeId]?.watch !== watch) { return; }
        delete moves[nodeId];
        mqtt_unsubscribe(watch);
        this.moveNodeInConfig(org, nodeId, fromProjectId, toProjectId);
        onChanged();
      });
    }

    // server_config is only fetched at startup, so it is told here what the server now believes.
    moveNodeInConfig(org, nodeId, fromProjectId, toProjectId) {
      const projects = this.projectsOf(org);
      const from = projects[fromProjectId]?.nodes;
      const to = projects[toProjectId] && (projects[toProjectId].nodes || (projects[toProjectId].nodes = {}));
      if (!to) { return; }
      to[nodeId] = {...(from?.[nodeId] || {}), lastseen: new Date().toISOString()};
      if (from) { delete from[nodeId]; }
    }

    renderProjectIdCell(node, onChanged) {
      const move = this.state.nodeMoves?.[node.nodeId];
      const pending = move && move.from === node.projectId;
      // i8n: false - the title is translated here, and the text is a project id
      return el('td', {
        i8n: false,
        style: 'cursor: pointer; position: relative;',
        title: pending ? getStringWith("Waiting for %s to report", node.nodeId) : getString("Click to change project"),
        onclick: (e) => {
          const dropdown = this.projectsDropdownForNode(this.state.org, pending ? move.to : node.projectId);
          dropdown.addEventListener('change', (changeEvent) => {
            this.onNodeProjectChange(node.nodeId, node.projectId, changeEvent.target, onChanged);
          });
          e.target.replaceWith(dropdown);
          dropdown.focus();
          // Close dropdown if focus lost
          dropdown.addEventListener('blur', onChanged);
        }
      }, [pending ? `${node.projectId} → ${move.to} …` : node.projectId]);
    }

   // Content of the OTA list card below the organization dropdown - only rendered once an org is selected
   otaRestContent() {
     return el('div', {}, [
       el('section', {}, [
         this.refreshableHeading("Existing OTA Files", this.getOtaFiles),
         this.state.elements.ota_files = this.otaFilesList(),
       ]), // section ota
     ]);
   }
   // Content of the OTA Upload card below the organization dropdown
   otaUploadRestContent() {
     return el('div', {}, [
       el('form', {action: '/ota_update', method: "post", enctype: "multipart/form-data",
         onsubmit: this.onOtaUpload.bind(this)}, [
         el('input', {id: "url2", name: "url", type: "hidden", value: `/dashboard/`}),
         el('input', {id: "lang", name: "lang", type: "hidden", value: language}),
         // The organization dropdown for this tab is a sibling of this form rather than inside it
         // (see renderSection), so the browser does not submit it. The server needs it: it checks
         // the OTAUPDATE permission against it and builds the upload directory from it, and
         // without it every upload is refused as "Permission denied to OTAUPDATE".
         // It must stay ahead of the file input. Multer fills req.body only from the parts that
         // arrive before the file, and the permission check runs while the file is being stored,
         // so a field placed after the file would not be there yet when it is read.
         el('input', {id: "otaorganization", name: "organization", type: "hidden", value: this.state.org}),
         el('section', {}, [
           el('label', {for: 'projects', textContent: "Project"}),
           this.state.elements.projectdropdown = this.projectDropdown(this.state.org)
         ]),
         el('section', {}, [
           el('label', {for: 'otakey', textContent: "OTA Key or Device ID"}),
           el('input', {id: "otakey", name: "otakey", type: "text", autocomplete: "otakey", required: true}),
         ]),
         el('section', {}, [
           el('label', {for: 'file', textContent: "File"}),
           // Files should be either frugal-iot.ino.bin or firmware.bin
           el('input', {id: "file", name: "file", type: "file", accept: ".bin",  onchange: this.onFile.bind(this), required: true}),
           el('p', {textContent: "(Max 4MB, .bin only, typically frugal-iot.ino.bin or firmware.bin)"}),
           el('p', {}, [getString("On PlatformIO The file is typically in "), el('code',{}, ['<project>/.pio/build/<your board>/firmware.bin'])]),
           el('p', {textContent: "If this directory is invisible to the file picker, copy the file somewhere else OR make an an alias to the .pio directory without a leading '.'"}),
           el('p', {}, [getString('On ArduinoIDE, first "Export Compiled Binary", then the file is typically in '), el('code',{}, ["<project>/build/<your board>/frugal-iot.ino.bin"])]),
           ]),
         el('button', {class: "submit", type: "submit", textContent: 'Upload'}),
       ]), //form
     ]);
   }
   // Content of the Admin tab below the organization dropdown - only rendered once an org is selected
   adminRestContent() {
     return el('div', {}, [
       el('section', {}, [
             this.refreshableHeading("Permissions", this.getPeopleList),
             // List of people and their permissions, with option to delete,
             this.state.elements.people_perms_list = this.peoplePermList(), // This gets replaced when actions taken
             // and form to add (dropdown of people and permissions)
             this.state.elements.people_list = this.peopleList(),
       ]),
     ]);
   }
   // ---- Retained messages ----
   //
   // Nodes publish almost everything retained, so the broker keeps the last value of every topic and
   // hands it to each new subscriber - which is how a card shows a reading straight away. The cost is
   // that a topic published by mistake outlives the mistake: rename a module, misspell a field, test
   // with the wrong node id, and it stays on the broker for ever, on every dashboard. Fixing the node
   // does not clear it and neither does restarting the broker. The only way is to publish an empty
   // message to that exact topic.
   //
   // Same mechanics as frugal-iot-server/scripts/clearretained.js, which is the version to reach for
   // when there is no browser.
   retainedRestContent() {
     const r = this.state.retained || (this.state.retained = { status: null, topics: [], pattern: '#' });
     return el('div', {class: 'retained'}, [
       el('div', {class: 'formgroup'}, [
         el('label', {for: 'retained_pattern', textContent: "Pattern"}),
         el('span', {class: 'retained__prefix', i8n: false, textContent: `${this.state.org}/`}),
         this.state.elements.retained_pattern = el('input', {id: 'retained_pattern', type: 'text',
           value: r.pattern, placeholder: 'lotus/+/sht30/#'}),
         el('button', {class: 'submit', type: 'button', textContent: "List",
           onclick: this.onRetainedList.bind(this)}),
       ]),
       el('p', {class: 'retained__help', textContent:
         "+ matches one level, # matches the rest. Look before deleting."}),
       this.state.elements.retained_result = this.retainedResult(),
     ]);
   }
   retainedResult() {
     const r = this.state.retained;
     if (r.status) return el('p', {i8n: false, textContent: r.status});
     if (!r.topics.length) return el('span', {});
     return el('div', {}, [
       el('p', {i8n: false, textContent: `${r.topics.length} retained topic(s)`}),
       el('ul', {class: 'retained__list'}, r.topics.map((t) =>
         el('li', {i8n: false, textContent: `${t.topic} = ${t.value}`}))),
       // Two steps on purpose: this cannot be undone, and a wildcard is easy to get wrong
       el('button', {class: 'submit', type: 'button',
         textContent: r.confirming ? `Yes - delete ${r.topics.length}` : "Delete these",
         onclick: this.onRetainedDelete.bind(this)}),
     ]);
   }
   retainedShow(status, topics, confirming) {
     this.state.retained = { pattern: this.state.retained.pattern, status, topics: topics || [], confirming };
     this.replaceElement('retained_result', this.retainedResult());
   }
   onRetainedList() {
     const pattern = retainedPattern(this.state.org, this.state.elements.retained_pattern.value);
     this.state.retained.pattern = this.state.elements.retained_pattern.value;
     const client = mqttTempConnect();
     if (!client) { this.retainedShow(getString("No broker credentials for this organization")); return; }
     this.retainedShow(getStringWith('Listening on %s ...', pattern));
     const found = new Map();
     client.on('message', (topic, payload, packet) => {
       // Only what the broker is holding. A live message arriving while we listen has the retain
       // flag clear, and clearing that would remove something nobody asked us to.
       if (packet.retain) found.set(topic, payload.toString());
     });
     client.on('error', (e) => { this.retainedShow(getStringWith('Could not connect: %s', e.message)); client.end(true); });
     client.on('connect', () => {
       client.subscribe(pattern, {qos: 0}, (err) => {
         if (err) { this.retainedShow(getStringWith('Could not subscribe: %s', err.message)); client.end(true); return; }
         // Retained messages all arrive at once on subscribe; this waits for them, not for news
         setTimeout(() => {
           client.end(true);
           const topics = [...found].map(([topic, value]) => ({topic, value})).sort((a, b) => a.topic.localeCompare(b.topic));
           this.retainedShow(topics.length ? null : getString("Nothing retained matches that pattern"), topics);
         }, 3000);
       });
     });
   }
   onRetainedDelete() {
     const r = this.state.retained;
     if (!r.confirming) { this.retainedShow(null, r.topics, true); return; }
     const topics = r.topics.map((t) => t.topic);
     this.retainedShow(getStringWith('Deleting %s ...', topics.length));
     /*
      * The server does the publishing, not this browser.
      *
      * A retained topic is removed by publishing an empty payload to it, and this used to do that
      * directly. It cannot any more: a user's broker credential may publish to "set/" topics only,
      * so that a dashboard cannot invent a reading. Worse, it failed with no sign of failing - the
      * broker acknowledges a QoS 1 publish before deciding whether it is allowed - which is how
      * "Deleted 23" came to be printed while all 23 were still there.
      */
     POST(`/retained_delete/${this.state.org}`, {topics}, (err, json) => {
       if (err) { this.retainedShow(getStringWith('Could not delete: %s', err.message)); return; }
       const failed = (json && json.failed) || 0;
       this.retainedShow(
         getStringWith('Deleted %s', (json && json.deleted) || 0) + (failed ? getStringWith(', %s failed', failed) : '') +
         '. ' + getString('If one comes back, a node is still publishing it.'));
     });
   }
   projectsRestContent() {
     return el('div', {}, [
       el('section', {}, [
             this.refreshableHeading("Projects", this.getProjectsList),
             // List of existing projects for this organization,
             this.state.elements.projects_display_list = this.projectsDisplayList(),
             // and, once expanded, a form to add a new project (id and name)
             this.state.elements.add_project = this.collapsibleArea('add_project', "Add Project", this.projectsAddForm),
       ]),
     ]);
   }
   // TODO-CSS cleanup - labels are too big
   // ADMIN, not WRITE: someone who can change things through the UI should not thereby get a raw
   // publish box - the UI constrains them to topics and values that mean something (D-32)
   messageRestContent() {
     return el('div', {}, [
         el('section', {}, [
           el('h3', {textContent: "Publish Message"}),
           el('form', {}, [
             el('div', {class: 'formgroup'}, [
               el('label', {for: 'msg_topic', textContent: "Topic"}),
               this.state.elements.msg_topic = el('input', {id: 'msg_topic', name: 'topic', type: 'text', placeholder: 'Enter topic', required: true}),
             ]),
             el('div', {class: 'formgroup'}, [
               el('label', {for: 'msg_value', textContent: "Value"}),
               this.state.elements.msg_value = el('input', {id: 'msg_value', name: 'value', type: 'text', placeholder: 'Enter value', required: true}),
             ]),
             el('div', {class: 'formgroup'}, [
               el('label', {for: 'msg_retain', textContent: "Retain"}),
               this.state.elements.msg_retain = el('input', {id: 'msg_retain', name: 'retain', type: 'checkbox'}),
             ]),
             el('div', {class: 'formgroup'}, [
               el('label', {for: 'msg_qos', textContent: "QoS"}),
               this.state.elements.msg_qos = el('select', {id: 'msg_qos', name: 'qos'}, [
                 el('option', {value: 0, textContent: "0", selected: true}),
                 el('option', {value: 1, textContent: "1"}),
                 el('option', {value: 2, textContent: "2"}),
               ]),
             ]),
             el('button', {class: 'submit', type: 'button', textContent: 'SEND', onclick: this.onPublishMessage.bind(this)}),
           ]),
         ]),
     ]);
   }
   // Content of the Nodes tab below the organization dropdown - only rendered once an org is selected
   nodesRestContent() {
     return el('div', {}, [
       this.refreshableHeading("Nodes in Organization", this.refreshNodesTable),
       this.state.elements.nodes_table = this.nodesTable(),
       el('section', {}, [
         this.refreshableHeading("Enrolled nodes", this.getEnrolledNodes),
         el('p', {textContent:
           "Nodes that have obtained broker credentials on first connection. " +
           "Forget reissues a new credential at next connection and is needed if memory has been erased. " +
           "Refused nodes are listed - click \"Failed - approve\" to allow (on next retry, typically 30 minutes)."}),
         this.state.elements.enrolled_nodes = this.enrolledNodesList(),
       ]),
       el('section', {}, [
         el('h3', {textContent: "Enrolment secret"}),
         el('p', {i8n: false, textContent: getString(
           "Compiled into firmware and used to request broker credential. " +
           "Add a second one to change it: both are accepted, so nodes already flashed keep working until you " +
           "withdraw the old one.")}),
         this.state.elements.enrolment_secrets = this.enrolmentSecretsList(),
       ]),
     ]);
   }
   // Content of the API tab below the organization dropdown - only rendered once an org is selected
   apiRestContent() {
     return el('div', {}, [
       el('section', {}, [
         this.refreshableHeading("Registered Platforms", this.getPlatformsList),
         this.state.elements.platforms_list_display = this.platformsListDisplay(),
       ]),
       el('section', {}, [
         this.state.elements.add_platform = this.collapsibleArea('add_platform', "Add Platform", this.platformRegisterForm),
       ]),
       el('section', {}, [
         this.refreshableHeading("Farms", this.getFarmsList),
         this.state.elements.farms_list_display = this.farmsListDisplay(),
       ]),
       el('section', {}, [
         this.state.elements.add_farm = this.collapsibleArea('add_farm', "Add Farm", this.farmRegisterForm),
       ]),
       el('section', {}, [
         this.refreshableHeading("Nodes in Farm", this.getFarmNodesList),
         this.state.elements.farm_nodes_table = this.farmNodesTable(),
       ]),
       el('section', {}, [
         this.refreshableHeading("Node Actions", this.getDeviceActionSchema),
         this.state.elements.farm_node_actions = this.farmNodeActions(),
         this.state.elements.action_section = this.actionSection(),
       ]),
     ]);
   }
   // The admin functions, described once. The project back (CARDS_UX.md 11) puts each in its own
   // card, by setting section="ota" and so on.
   adminSections() {
     return [
       { key: 'ota',   title: "OTA",   orgs: 'otaListOrgs', dropdown: 'otaorgsdropdown',   rest: 'ota_rest',   content: this.otaRestContent },
       { key: 'otaupload', title: "OTA Upload", orgs: 'otaOrgs', dropdown: 'otauploadorgsdropdown', rest: 'otaupload_rest', content: this.otaUploadRestContent },
       { key: 'admin',   title: "Admin",   orgs: 'adminOrgs', dropdown: 'adminorgsdropdown',   rest: 'admin_rest',   content: this.adminRestContent },
       { key: 'projects', title: "Projects", orgs: 'adminOrgs', dropdown: 'projectsorgsdropdown', rest: 'projects_rest', content: this.projectsRestContent },
       { key: 'message', title: "Message", orgs: 'adminOrgs', dropdown: 'messageorgsdropdown', rest: 'message_rest', content: this.messageRestContent },
       { key: 'retained', title: "Retained", orgs: 'adminOrgs', dropdown: 'retainedorgsdropdown', rest: 'retained_rest', content: this.retainedRestContent },
       { key: 'nodes', title: "Nodes", orgs: 'adminOrgs', dropdown: 'nodesorgsdropdown', rest: 'nodes_rest', content: this.nodesRestContent },
       { key: 'bridges', title: "Bridges", orgs: 'adminOrgs', dropdown: 'bridgesorgsdropdown', rest: 'bridges_rest', content: this.bridgesRestContent },
       { key: 'grafana', title: "Grafana", orgs: 'readOrgs', dropdown: 'grafanaorgsdropdown', rest: 'grafana_rest', content: this.grafanaRestContent },
       { key: 'mcp', title: "AI assistants", orgs: 'mcpOrgs', dropdown: 'mcporgsdropdown', rest: 'mcp_rest', content: this.mcpRestContent },
       { key: 'opensearch', title: "OpenSearch", orgs: 'readOrgs', dropdown: 'opensearchorgsdropdown', rest: 'opensearch_rest', content: this.openSearchRestContent },
       { key: 'forwarders', title: "Forwarders", orgs: 'adminOrgs', dropdown: 'forwardersorgsdropdown', rest: 'forwarders_rest', content: this.forwardersRestContent },
       { key: 'api',   title: "API",   orgs: 'adminOrgs', dropdown: 'apiorgsdropdown',   rest: 'api_rest',   content: this.apiRestContent },
     ];
   }
   // Just one section, with no tab strip around it - what an admin card holds
   /*
    * One section on its own, which is how the project's back shows each admin card (cards.js).
    *
    * No organization dropdown when the card was given one. The page's own selector - in the wrapper
    * above the cards - has already decided, and cards.js passes it as the `org` attribute, so a
    * dropdown here would be a second control for a choice already made. It is still offered when
    * the element was created without an org, the only case where the card could not otherwise be
    * used at all; `el` omits an undefined attribute, so the two cases are distinguishable.
    */
   renderSection(key) {
     if (key === 'flash') return el('div', {class: 'mqtt-admin'}, [el('mqtt-flash', {org: this.state.org, project: this.getAttribute('project') || undefined})]);
     const section = this.adminSections().find((s) => s.key === key);
     if (!section) { XXX(["No such admin section", key]); return null; }
     if (!this[section.orgs].length) return null; // no permission for it
     return el('div', {class: 'mqtt-admin'}, [
       this.state.org ? null
         : (this.state.elements[section.dropdown] = el('span', {textContent: "Waiting"})),
       // message() had nowhere to write until now, so every failed fetch reported itself only to
       // the console. One line per card, above whatever that card is saying.
       this.state.elements.message = el('div', {class: 'message', i8n: false,
         textContent: this.state.message || ''}),
       this.state.elements[section.rest] = this.gatedContent(section),
     ]);
   }

   /*
    * One admin section, always. This element is created by cards.js, once per card on the project's
    * back, with a `section` attribute saying which - there is no longer a tabbed page that shows
    * them all at once.
    */
   render() {
     if (!this.state.section) {
       XXX(["mqtt-admin needs a section attribute - it renders one admin card, not a page"]);
       return null;
     }
     return [el('link', {rel: 'stylesheet', href: CssUrl}), this.renderSection(this.state.section)];
   }
}
customElements.define('mqtt-admin', MqttAdmin);

