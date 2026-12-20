// 댓글 AI 분석 결과를 로그인한 계정별로 저장·불러오기·삭제한다 (Vercel에 연결한 Neon Postgres)
// 저장한 기록은 그 계정만 볼 수 있다. 같은 영상을 다시 저장하면 덮어쓴다.
import { neon } from '@neondatabase/serverless';
import { handle, json, readJson, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';

const MAX_BYTES = 4_000_000; // Vercel 함수 요청 한도(4.5MB)보다 조금 작게
const MAX_ROWS = 200;        // 계정당 보관 개수. 넘으면 오래된 것부터 지운다

let sql, ready;
async function db() {
  // Vercel에서 연결할 때 이름 앞에 글자(예: STORAGE_)를 붙였어도 찾는다
  const key = ['DATABASE_URL', 'POSTGRES_URL'].find(k => process.env[k])
    || Object.keys(process.env).find(k => /_(DATABASE_URL|POSTGRES_URL)$/.test(k) && /^postgres(ql)?:\/\//.test(process.env[k]));
  const url = key && process.env[key];
  if (!url) throw new HttpError(503, '분석 기록 저장소(데이터베이스)가 아직 연결되지 않았습니다. 관리자에게 문의해 주세요.', { noDb: true });
  sql ||= neon(url);
  ready ||= sql`CREATE TABLE IF NOT EXISTS yt_analyses (
      email text NOT NULL,
      video_id text NOT NULL,
      title text NOT NULL DEFAULT '',
      channel text NOT NULL DEFAULT '',
      comment_count integer NOT NULL DEFAULT 0,
      complete boolean NOT NULL DEFAULT false,
      saved_at timestamptz NOT NULL DEFAULT now(),
      data jsonb NOT NULL,
      PRIMARY KEY (email, video_id)
    )`.catch(e => { ready = null; throw e; });
  await ready;
  return sql;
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
    const [row] = await q`SELECT video_id, saved_at, data FROM yt_analyses WHERE email = ${user.email} AND video_id = ${videoId(id)}`;
    if (!row) throw new HttpError(404, '저장된 분석을 찾지 못했습니다. 삭제되었을 수 있습니다.');
    return json(200, { item: row });
  }
  const items = await q`SELECT video_id, title, channel, comment_count, complete, saved_at
    FROM yt_analyses WHERE email = ${user.email} ORDER BY saved_at DESC LIMIT ${MAX_ROWS}`;
  return json(200, { items });
});

export const POST = handle(async request => {
  const user = await requireUser(request);
  const body = await readJson(request, MAX_BYTES);
  const q = await db();
  const id = videoId(body.videoId);

  if (body.action === 'delete') {
    await q`DELETE FROM yt_analyses WHERE email = ${user.email} AND video_id = ${id}`;
    return json(200, { ok: true });
  }

  const data = body.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.comments)) throw new HttpError(400, '저장할 분석 데이터가 없습니다.');
  const [row] = await q`INSERT INTO yt_analyses (email, video_id, title, channel, comment_count, complete, saved_at, data)
    VALUES (${user.email}, ${id}, ${str(body.title, 300)}, ${str(body.channel, 200)}, ${data.comments.length}, ${!!body.complete}, now(), ${JSON.stringify(data)}::jsonb)
    ON CONFLICT (email, video_id) DO UPDATE SET title = EXCLUDED.title, channel = EXCLUDED.channel, comment_count = EXCLUDED.comment_count,
      complete = EXCLUDED.complete, saved_at = now(), data = EXCLUDED.data
    RETURNING saved_at`;
  await q`DELETE FROM yt_analyses WHERE email = ${user.email} AND video_id IN (
    SELECT video_id FROM yt_analyses WHERE email = ${user.email} ORDER BY saved_at DESC OFFSET ${MAX_ROWS})`;
  return json(200, { ok: true, saved_at: row.saved_at });
});
