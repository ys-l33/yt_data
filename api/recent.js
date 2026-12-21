// 홈 화면의 "최근 작업"을 계정별로 저장한다. 어느 브라우저에서 로그인해도 같은 목록이 보인다.
// 목록 전체(최대 20건)를 한 줄로 저장하고, 바뀔 때마다 통째로 바꾼다.
import { handle, json, readJson, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { db } from './_lib/db.js';

const MAX_ITEMS = 20;
const MAX_BYTES = 60_000;

function clean(items) {
  if (!Array.isArray(items)) throw new HttpError(400, '최근 작업 목록이 올바르지 않습니다.');
  const out = items.slice(0, MAX_ITEMS).map(it => {
    if (!it || typeof it !== 'object' || typeof it.tab !== 'string' || !/^[a-z]{2,20}$/.test(it.tab)) throw new HttpError(400, '최근 작업 항목이 올바르지 않습니다.');
    const values = {};
    for (const [k, v] of Object.entries(it.values && typeof it.values === 'object' ? it.values : {})) {
      if (!/^[A-Za-z][\w-]{0,40}$/.test(k)) continue;
      if (typeof v === 'boolean') values[k] = v;
      else if (typeof v === 'string') values[k] = v.slice(0, 5000);
    }
    return { tab: it.tab, label: String(it.label || '').slice(0, 100), values, at: Number(it.at) || Date.now() };
  });
  if (JSON.stringify(out).length > MAX_BYTES) throw new HttpError(413, '최근 작업 기록이 너무 큽니다.');
  return out;
}

export const GET = handle(async request => {
  const user = await requireUser(request, { ai: false });
  const q = await db('yt_recent');
  const [row] = await q`SELECT items FROM yt_recent WHERE email = ${user.email}`;
  return json(200, { items: row?.items || [] });
});

export const POST = handle(async request => {
  const user = await requireUser(request, { ai: false });
  const body = await readJson(request, 80_000);
  const items = clean(body.items);
  const q = await db('yt_recent');
  await q`INSERT INTO yt_recent (email, items) VALUES (${user.email}, ${JSON.stringify(items)}::jsonb)
    ON CONFLICT (email) DO UPDATE SET items = EXCLUDED.items, updated_at = now()`;
  return json(200, { ok: true, count: items.length });
});
