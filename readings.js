/*
 * Frugal IoT client - what graph.html and map.html share: the page's URL, the /api/data request it
 * makes, the SenML that comes back, and what the schema says about a field. Neither Chart.js nor
 * Leaflet, so each page loads only its own drawing library.
 */

import { moduleBaseId, server_config } from './core.js';

export const UNIT_MS = { m: 60000, h: 3600000, d: 86400000 };
const AGG_SUFFIX = /\/(mean|min|max|count)$/;

// from/to as the server takes them, or "-7d", "-12h", "-30m": that long before now. A relative time
// is for a link that is kept - on the front page, or bookmarked - and should show the latest readings
export function resolveTime(v, now = Date.now()) {
  const m = /^-(\d+)([mhd])$/.exec(v || '');
  return m ? String(now - Number(m[1]) * UNIT_MS[m[2]]) : (v || '');
}

// What the page's URL asks for
export function graphParams(search, now = Date.now()) {
  const p = new URLSearchParams(search);
  const devices = p.getAll('device').flatMap((d) => d.split(',')).map((d) => d.trim()).filter(Boolean);
  const bucket = p.get('bucket') || '';
  const m = /^(\d+)([mhd])$/.exec(bucket);
  return {
    devices,
    from: resolveTime(p.get('from'), now),
    to: resolveTime(p.get('to'), now),
    bucket: m ? bucket : '',
    bucketMs: m ? Number(m[1]) * UNIT_MS[m[2]] : 0,
    tz: p.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    title: p.get('title') || '',
  };
}

// The /api/data request for those
export function dataUrl({ devices, from, to, bucket, tz }, agg = 'mean,min,max') {
  const q = new URLSearchParams();
  devices.forEach((d) => q.append('device', d));
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (bucket) { q.set('bucket', bucket); q.set('agg', agg); }
  q.set('tz', tz);
  return `/api/data?${q}`;
}

export function locationsUrl(nodes, { from, to, bucket, tz }) {
  const q = new URLSearchParams();
  q.set('node', nodes.join(','));
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (bucket) q.set('bucket', bucket);
  q.set('tz', tz);
  return `/api/locations?${q}`;
}

// What to call a node: its frugal_iot/name if /api/locations had one, else its id - as usableName does
export function nodeLabel(node, entry) {
  return (entry && entry.name) || node.split('/').pop();
}

// node -> its /api/locations entry, for the names: no bucket, so no history is read.
// A failure costs only the names
export async function nodeEntries(nodes, params) {
  try {
    const response = await fetch(locationsUrl(nodes, { ...params, bucket: '' }));
    if (!response.ok) return new Map();
    return new Map((await response.json()).nodes.map((n) => [n.node, n]));
  } catch {
    return new Map();
  }
}

/*
 * SenML (API.md 4.2: a base record per node, times relative to it, in seconds) into one entry per
 * node and field: { node, module, field, points: [{ t, v }] } unbucketed, or { node, module, field,
 * mean, min, max: [{ t, v }] } bucketed. Sorted by node, then field.
 */
export function seriesFromSenML(pack) {
  const out = new Map();
  let bn = '';
  let bt = 0;
  for (const r of pack || []) {
    if (r.bn !== undefined) { bn = r.bn; bt = r.bt || 0; }
    if (r.n === undefined || typeof r.v !== 'number') continue;
    const agg = (AGG_SUFFIX.exec(r.n) || [])[1];
    const name = agg ? r.n.replace(AGG_SUFFIX, '') : r.n;
    const [module, field] = name.split('/');
    const node = bn.replace(/\/$/, '');
    const key = `${node}/${name}`;
    if (!out.has(key)) out.set(key, { node, module, field });
    const s = out.get(key);
    const list = agg || 'points';
    (s[list] ||= []).push({ t: Math.round((bt + (r.t || 0)) * 1000), v: r.v });
  }
  return [...out.values()].sort((a, b) => (`${a.node}/${a.module}/${a.field}` < `${b.node}/${b.module}/${b.field}` ? -1 : 1));
}

// What the schema (from /config.json) says about a field: { name, units, color, min, max }, all optional
export function fieldInfo(module, field) {
  const schema = (server_config && server_config.schema) || {};
  const base = moduleBaseId(module);
  const mod = base && schema.modules && schema.modules[base];
  const def = (mod && mod.topics && mod.topics.find((t) => t.leaf === field)) || {};
  const topic = (schema.topics && schema.topics[def.leaf_from || field]) || {};
  const pick = (k) => (def[k] !== undefined ? def[k] : topic[k]);
  const suffix = base && base !== module ? ` ${module.slice(base.length).replace(/^[-_]/, '')}` : '';
  return {
    name: (pick('name') || field) + suffix,
    units: pick('units'),
    color: pick('color'),
    min: pick('min'),
    max: pick('max'),
  };
}
