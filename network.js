/*
 * The Network card on a project's back: its devices as a tree, each under the device it reaches the
 * broker through, from MqttTopicProject.routeTree. SVG, laid out here - a tree this size needs no
 * graph library. See NETWORK_ROUTING_PHASE3_PLAN.md section 4 in the firmware.
 */
import { el, getString } from './core.js';

const SVG = 'http://www.w3.org/2000/svg';
const BOX_W = 150;   // A device's box
const BOX_H = 44;
const GAP_X = 16;    // Between neighbouring boxes
const ROW_H = 96;    // From one level to the next - room for the link's name on the edge
const PAD = 8;
const LABEL_MAX = 20;

function svg(tag, attrs = {}, children = []) {
  const e = document.createElementNS(SVG, tag);
  Object.entries(attrs).forEach(([k, v]) => { if ((v !== null) && (v !== undefined)) e.setAttribute(k, v); });
  children.filter(Boolean).forEach((c) => e.appendChild(c));
  return e;
}
function text(x, y, content, cls) {
  const t = svg('text', { x, y, class: cls, 'text-anchor': 'middle' });
  t.textContent = content;
  return t;
}
const short = (s) => { s = String(s); return (s.length > LABEL_MAX) ? `${s.slice(0, LABEL_MAX - 1)}…` : s; };

// x of each entry's centre: leaves take the next slot in turn, a parent sits over its children
function layout(roots) {
  let slot = 0;
  let depthMax = 0;
  const place = (e, depth) => {
    e.depth = depth;
    depthMax = Math.max(depthMax, depth);
    if (e.children.length) {
      e.children.forEach((c) => place(c, depth + 1));
      e.x = (e.children[0].x + e.children[e.children.length - 1].x) / 2;
    } else {
      e.x = PAD + (slot++ * (BOX_W + GAP_X)) + (BOX_W / 2);
    }
  };
  roots.forEach((r) => place(r, 0));
  return { width: (2 * PAD) + Math.max(1, slot) * (BOX_W + GAP_X) - GAP_X, height: (2 * PAD) + (depthMax * ROW_H) + BOX_H };
}

// "cost 12, 3 hops", or why there is none
function routeText(e) {
  if (e.kind === 'broker') return getString('Broker');
  if (e.kind === 'external') return getString('Not in this project');
  if (e.loop) return getString('Loop');
  if (e.cost === null) return getString('No uplink reported');
  if (Number(e.cost) >= 255) return getString('No route');
  const hops = (e.hops === null) ? '' : `, ${e.hops} ${(String(e.hops) === '1') ? getString('hop') : getString('hops')}`;
  return `${getString('cost')} ${e.cost}${hops}`;
}

function renderNetwork(projectMt) {
  const roots = projectMt ? projectMt.routeTree : [];
  if (!roots.length) return el('div', { class: 'fi-network__empty', textContent: 'Waiting for devices' });
  const { width, height } = layout(roots);
  const edges = [];
  const boxes = [];
  const y = (e) => PAD + (e.depth * ROW_H);
  const draw = (e) => {
    e.children.forEach((c) => {
      const x1 = e.x; const y1 = y(e) + BOX_H; const x2 = c.x; const y2 = y(c);
      edges.push(svg('line', { x1, y1, x2, y2, class: `fi-network__edge fi-network__edge--${(c.link || 'none').toLowerCase().replace(/[^a-z]/g, '')}` }));
      if (c.link) edges.push(text((x1 + x2) / 2, (y1 + y2) / 2 + 4, c.link, 'fi-network__link'));
      draw(c);
    });
    const cls = ['fi-network__node', `fi-network__node--${e.kind}`, e.status ? `fi-network__node--${e.status}` : null,
      e.loop ? 'fi-network__node--loop' : null].filter(Boolean).join(' ');
    const title = svg('title');
    title.textContent = e.nodeMt ? `${e.label} (${e.id})` : e.label;
    boxes.push(svg('g', { class: cls, 'data-node': e.nodeMt ? e.id : null }, [
      title,
      svg('rect', { x: e.x - (BOX_W / 2), y: y(e), width: BOX_W, height: BOX_H, rx: (e.kind === 'node') ? 6 : 20 }),
      text(e.x, y(e) + 18, short(e.label), 'fi-network__label'),
      text(e.x, y(e) + 35, routeText(e), 'fi-network__route'),
    ]));
  };
  roots.forEach(draw);
  return el('div', { class: 'fi-network' }, [
    svg('svg', { class: 'fi-network__svg', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img' }, [...edges, ...boxes]),
  ]);
}

export { renderNetwork, layout };
