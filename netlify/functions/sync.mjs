import { getStore } from '@netlify/blobs';

// /api/sync 핵심 로직 (저장소를 주입받는 구조라서 로컬 테스트가 가능합니다)
//
// 클라이언트(index.html)와의 약속
//   POST   /api/sync                         body: { votes:[{id,payload}], scores:[{id,payload}] }
//   GET    /api/sync?room=방코드 | ?all=1    → { votes:[{id,...payload}], scores:[{id,...payload}] }
//   DELETE /api/sync?kind=votes|scores&room=방코드 | &all=1
//
// 저장 구조 (Netlify Blobs)
//   votes/<방>/<참여자>  : { items: { <선택ID>: payload } }   ← 참여자 1명 = blob 1개 (서로 덮어쓰지 않음)
//   scores/<방>/<결과ID> : { id, payload }

const MAX_ITEMS_PER_REQUEST = 200;
const MAX_PAYLOAD_BYTES = 4000;
const READ_CONCURRENCY = 20;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });

// 클라이언트와 같은 규칙(영문/숫자/한글/_/-만 허용)으로 키를 안전하게 만든다
function safeKey(value, max = 60) {
  const s = String(value == null ? '' : value).trim().slice(0, max).replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
  return s || '_';
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.id !== 'string' || entry.id.length < 1 || entry.id.length > 200) return false;
  const p = entry.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (JSON.stringify(p).length > MAX_PAYLOAD_BYTES) return false;
  return true;
}

function stamp(payload) {
  const t = Number(payload.updatedAt);
  return Number.isFinite(t) ? t : 0;
}

async function mapLimit(items, limit, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  }
  return out;
}

async function listKeys(store, prefix) {
  const res = await store.list({ prefix });
  return (res.blobs || []).map((b) => b.key);
}

async function handlePost(req, store) {
  let body;
  try {
    body = await req.json();
  } catch (e) {
    return json({ ok: false, error: 'invalid json' }, 400);
  }
  const votes = Array.isArray(body && body.votes) ? body.votes : [];
  const scores = Array.isArray(body && body.scores) ? body.scores : [];
  if (votes.length + scores.length > MAX_ITEMS_PER_REQUEST) {
    return json({ ok: false, error: 'too many items' }, 413);
  }

  let saved = 0;

  // 선택(votes): 참여자별로 묶어서 저장
  const byVoter = new Map();
  for (const entry of votes) {
    if (!validEntry(entry)) continue;
    const p = entry.payload;
    const key = `votes/${safeKey(p.roomCode || 'default')}/${safeKey(p.voterId || p.uid || 'anon', 80)}`;
    if (!byVoter.has(key)) byVoter.set(key, []);
    byVoter.get(key).push(entry);
  }
  for (const [key, entries] of byVoter) {
    const doc = (await store.get(key, { type: 'json' })) || { items: {} };
    if (!doc.items || typeof doc.items !== 'object') doc.items = {};
    for (const { id, payload } of entries) {
      const prev = doc.items[id];
      if (prev && stamp(prev) > stamp(payload)) continue; // 더 최신 기록이 이미 있으면 유지
      doc.items[id] = payload;
      saved++;
    }
    await store.setJSON(key, doc);
  }

  // 최종 결과(scores): 결과 1건 = blob 1개
  for (const entry of scores) {
    if (!validEntry(entry)) continue;
    const p = entry.payload;
    const key = `scores/${safeKey(p.roomCode || 'default')}/${safeKey(entry.id, 160)}`;
    const prev = await store.get(key, { type: 'json' });
    if (prev && prev.payload && stamp(prev.payload) > stamp(p)) continue;
    await store.setJSON(key, { id: entry.id, payload: p });
    saved++;
  }

  return json({ ok: true, saved });
}

async function handleGet(url, store) {
  const all = url.searchParams.get('all') === '1';
  const room = (url.searchParams.get('room') || '').trim();
  if (!all && !room) return json({ ok: false, error: 'room or all required' }, 400);

  const roomPart = all ? '' : `${safeKey(room)}/`;
  const matchRoom = (p) => all || String(p.roomCode || '').trim() === room;

  const voteKeys = await listKeys(store, `votes/${roomPart}`);
  const scoreKeys = await listKeys(store, `scores/${roomPart}`);

  const voteDocs = await mapLimit(voteKeys, READ_CONCURRENCY, (k) => store.get(k, { type: 'json' }));
  const scoreDocs = await mapLimit(scoreKeys, READ_CONCURRENCY, (k) => store.get(k, { type: 'json' }));

  const votes = [];
  for (const doc of voteDocs) {
    if (!doc || !doc.items) continue;
    for (const [id, p] of Object.entries(doc.items)) {
      if (matchRoom(p)) votes.push({ ...p, id });
    }
  }
  const scores = [];
  for (const doc of scoreDocs) {
    if (!doc || !doc.payload) continue;
    if (matchRoom(doc.payload)) scores.push({ ...doc.payload, id: doc.id });
  }
  return json({ ok: true, votes, scores });
}

async function handleDelete(url, store) {
  const kind = url.searchParams.get('kind');
  if (kind !== 'votes' && kind !== 'scores') return json({ ok: false, error: 'kind must be votes or scores' }, 400);
  const all = url.searchParams.get('all') === '1';
  const room = (url.searchParams.get('room') || '').trim();
  if (!all && !room) return json({ ok: false, error: 'room or all required' }, 400);

  const keys = await listKeys(store, `${kind}/${all ? '' : `${safeKey(room)}/`}`);
  await mapLimit(keys, READ_CONCURRENCY, (k) => store.delete(k));
  return json({ ok: true, deleted: keys.length });
}

async function handleSync(req, store) {
  try {
    const url = new URL(req.url);
    if (req.method === 'POST') return await handlePost(req, store);
    if (req.method === 'GET') return await handleGet(url, store);
    if (req.method === 'DELETE') return await handleDelete(url, store);
    return json({ ok: false, error: 'method not allowed' }, 405);
  } catch (e) {
    console.error('sync error', e);
    return json({ ok: false, error: 'server error' }, 500);
  }
}

// /api/sync 로 들어오는 요청을 처리합니다 (Netlify Functions v2)
export default async (req) => {
  const store = getStore({ name: 'gambling-sim', consistency: 'strong' });
  return handleSync(req, store);
};

export const config = { path: '/api/sync' };
