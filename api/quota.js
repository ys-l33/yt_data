// YouTube API 할당량 사용량을 계정별·날짜별(태평양 시간)로 기록한다. 어느 브라우저에서 쓰든 합산된다.
// 실제 할당량은 Google이 API 키별로 세므로, 이 값은 사이트에서 쓴 만큼을 더한 추정치다.
import { handle, json, readJson, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { db } from './_lib/db.js';

const day = v => {
  const d = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HttpError(400, '날짜가 올바르지 않습니다.');
  return d;
};

export const GET = handle(async request => {
  const user = await requireUser(request, { ai: false });
  const q = await db('yt_quota');
  const d = day(new URL(request.url).searchParams.get('day'));
  const [row] = await q`SELECT used FROM yt_quota WHERE email = ${user.email} AND day = ${d}`;
  return json(200, { day: d, used: row?.used || 0 });
});

export const POST = handle(async request => {
  const user = await requireUser(request, { ai: false });
  const body = await readJson(request, 10_000);
  const d = day(body.day);
  const add = Math.round(Number(body.add));
  if (!Number.isFinite(add) || add < 0 || add > 100_000) throw new HttpError(400, '사용량 값이 올바르지 않습니다.');
  const q = await db('yt_quota');
  const [row] = await q`INSERT INTO yt_quota (email, day, used) VALUES (${user.email}, ${d}, ${add})
    ON CONFLICT (email, day) DO UPDATE SET used = yt_quota.used + EXCLUDED.used, updated_at = now()
    RETURNING used`;
  // 오래된 기록은 정리한다 (최근 40일만 보관)
  if (Math.random() < 0.05) await q`DELETE FROM yt_quota WHERE email = ${user.email} AND day < ${new Date(Date.now() - 40 * 864e5).toISOString().slice(0, 10)}`;
  return json(200, { day: d, used: row.used });
});
