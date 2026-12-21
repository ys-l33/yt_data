// (테스트 중) 영상 AI 분석 결과를 계정별로 저장·불러오기·삭제한다. 같은 영상을 다시 저장하면 덮어쓴다.
import { handle, json, readJson, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { db as openDb } from './_lib/db.js';

const MAX_ROWS = 200;

async function db() {
  try {
    return await openDb('yt_vision');
  } catch (err) {
    if (err instanceof HttpError && err.status === 503) err.message = '분석 기록 저장소(데이터베이스)가 아직 연결되지 않았습니다. 관리자에게 문의해 주세요.';
    throw err;
  }
}

const videoId = v => {
  const id = String(v || '');
  if (!/^[\w-]{11}$/.test(id)) throw new HttpError(400, '영상 ID가 올바르지 않습니다.');
  return id;
};
const str = (v, max) => String(v ?? '').slice(0, max);

export const GET = handle(async request => {
  const user = await requireUser(request);
  const q = await db();
  const id = new URL(request.url).searchParams.get('video');
  if (id) {
    const [row] = await q`SELECT video_id, saved_at, data FROM yt_vision WHERE email = ${user.email} AND video_id = ${videoId(id)}`;
    if (!row) throw new HttpError(404, '저장된 분석을 찾지 못했습니다. 삭제되었을 수 있습니다.');
    return json(200, { item: row });
  }
  const items = await q`SELECT video_id, title, channel, duration, model, saved_at
    FROM yt_vision WHERE email = ${user.email} ORDER BY saved_at DESC LIMIT ${MAX_ROWS}`;
  return json(200, { items });
});

export const POST = handle(async request => {
  const user = await requireUser(request);
  const body = await readJson(request, 1_000_000);
  const q = await db();
  const id = videoId(body.videoId);

  if (body.action === 'delete') {
    await q`DELETE FROM yt_vision WHERE email = ${user.email} AND video_id = ${id}`;
    return json(200, { ok: true });
  }

  const data = body.data;
  if (!data || typeof data !== 'object' || !data.result?.data) throw new HttpError(400, '저장할 분석 데이터가 없습니다.');
  const [row] = await q`INSERT INTO yt_vision (email, video_id, title, channel, duration, model, saved_at, data)
    VALUES (${user.email}, ${id}, ${str(body.title, 300)}, ${str(body.channel, 200)}, ${Math.round(Number(body.duration) || 0)}, ${str(data.result.model, 80)}, now(), ${JSON.stringify(data)}::jsonb)
    ON CONFLICT (email, video_id) DO UPDATE SET title = EXCLUDED.title, channel = EXCLUDED.channel, duration = EXCLUDED.duration,
      model = EXCLUDED.model, saved_at = now(), data = EXCLUDED.data
    RETURNING saved_at`;
  await q`DELETE FROM yt_vision WHERE email = ${user.email} AND video_id IN (
    SELECT video_id FROM yt_vision WHERE email = ${user.email} ORDER BY saved_at DESC OFFSET ${MAX_ROWS})`;
  return json(200, { ok: true, saved_at: row.saved_at });
});
