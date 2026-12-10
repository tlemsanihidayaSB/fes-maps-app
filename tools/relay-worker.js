/**
 * Fès Maps — places relay (Cloudflare Worker).
 * The map is public, so it cannot hold a GitHub key. This Worker holds it (secret GITHUB_TOKEN) and is the only
 * thing that writes to GitHub. It accepts nothing but place changes and saves them in data/places.json of the
 * repository, as ordinary commits, so every change has history and can be undone.
 *
 *   GET  /            → { ok, records }
 *   POST / { action: 'upsert' | 'remove', records: [...] } → { ok, records }
 *   record: { id, kind: 'add', lon, lat, type, name, nameEn }  |  { id, kind: 'delete', name }  |  { id: 'sz:…', kind: 'size', value }  |  { id: 'nm:<place>', kind: 'name', name, nameEn }
 */
const REPO = 'tlemsanihidayaSB/fes-maps-app';
const PATH = 'data/places.json';
const BRANCH = 'main';
const MAX_RECORDS = 5000;
const AREA = { w: -6, e: -4, s: 33.5, n: 34.6 }; // greater Fès, with margin: anything else is refused

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } });

const b64decode = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, '')), (c) => c.charCodeAt(0)));
const b64encode = (s) => { const bytes = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };

async function gh(env, method, body) {
  const url = `https://api.github.com/repos/${REPO}/contents/${PATH}` + (method === 'GET' ? `?ref=${BRANCH}` : '');
  return fetch(url, {
    method,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'fes-maps-relay', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function readFile(env) {
  const res = await gh(env, 'GET');
  if (res.status === 404) return { records: [], sha: null };
  if (!res.ok) throw new Error(`GitHub read failed (${res.status})`);
  const f = await res.json();
  const data = JSON.parse(b64decode(f.content || '') || '{}');
  return { records: Array.isArray(data.records) ? data.records : [], sha: f.sha };
}

const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
function clean(r) {
  const id = text(r && r.id, 80);
  if (!/^[A-Za-z0-9][A-Za-z0-9:_\-]{0,79}$/.test(id)) return null;
  if (r.kind === 'delete') return { id, kind: 'delete', name: text(r.name, 200) };
  if (r.kind === 'name') { const name = text(r.name, 200); return name ? { id, kind: 'name', name, nameEn: text(r.nameEn, 200) } : null; }
  if (r.kind === 'size') { const v = Number(r.value); return v >= 0.3 && v <= 4 ? { id, kind: 'size', value: Math.round(v * 100) / 100 } : null; }
  const lon = Number(r.lon), lat = Number(r.lat);
  if (!(lon > AREA.w && lon < AREA.e && lat > AREA.s && lat < AREA.n)) return null;
  const name = text(r.name, 200);
  if (!name) return null;
  return { id, kind: 'add', lon: Math.round(lon * 1e7) / 1e7, lat: Math.round(lat * 1e7) / 1e7, type: text(r.type, 40), name, nameEn: text(r.nameEn, 200) };
}

async function change(env, action, incoming) {
  const okId = (id) => /^[A-Za-z0-9][A-Za-z0-9:_\-]{0,79}$/.test(id);
  const recs = action === 'remove'
    ? incoming.map((r) => ({ id: text(r && r.id, 80) })).filter((r) => okId(r.id))
    : incoming.map(clean).filter(Boolean);
  if (!recs.length) throw new Error('nothing valid to save');
  for (let attempt = 0; attempt < 4; attempt++) { // retry if two people save at the same moment
    const { records, sha } = await readFile(env);
    const byId = new Map(records.map((r) => [r.id, r]));
    const words = [];
    for (const r of recs) {
      if (action === 'remove') { if (byId.delete(r.id)) words.push(`undo ${r.id}`); }
      else { byId.set(r.id, { ...r, updated: new Date().toISOString() }); words.push(`${r.kind === 'delete' ? 'delete' : 'add'} ${r.name || r.id}`); }
    }
    const next = [...byId.values()];
    if (next.length > MAX_RECORDS) throw new Error('the list is full');
    const res = await gh(env, 'PUT', {
      message: `Map edit: ${words.join(', ').slice(0, 120) || 'no change'}`,
      content: b64encode(JSON.stringify({ records: next }, null, 1) + '\n'),
      branch: BRANCH,
      ...(sha ? { sha } : {}),
    });
    if (res.ok) return next;
    if (res.status !== 409 && res.status !== 422) throw new Error(`GitHub save failed (${res.status})`);
  }
  throw new Error('too many people saving at once — try again');
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (!env.GITHUB_TOKEN) return json({ ok: false, error: 'relay not configured (missing GITHUB_TOKEN)' }, 500);
    try {
      if (req.method === 'GET') return json({ ok: true, records: (await readFile(env)).records });
      if (req.method === 'POST') {
        const raw = await req.text();
        if (raw.length > 200000) return json({ ok: false, error: 'request too large' }, 413);
        const body = JSON.parse(raw);
        if (!['upsert', 'remove'].includes(body.action)) return json({ ok: false, error: 'unknown action' }, 400);
        const list = (body.records || []).slice(0, 500);
        return json({ ok: true, records: await change(env, body.action, list) });
      }
      return json({ ok: false, error: 'method not allowed' }, 405);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 500);
    }
  },
};
