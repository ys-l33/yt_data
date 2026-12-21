// Vercel에 연결한 Neon Postgres. 표는 처음 쓸 때 자동으로 만든다.
import { neon } from '@neondatabase/serverless';
import { HttpError } from './http.js';

const TABLES = {
  yt_analyses: `CREATE TABLE IF NOT EXISTS yt_analyses (
      email text NOT NULL,
      video_id text NOT NULL,
      title text NOT NULL DEFAULT '',
      channel text NOT NULL DEFAULT '',
      comment_count integer NOT NULL DEFAULT 0,
      complete boolean NOT NULL DEFAULT false,
      saved_at timestamptz NOT NULL DEFAULT now(),
      data jsonb NOT NULL,
      PRIMARY KEY (email, video_id)
    )`,
  yt_vision: `CREATE TABLE IF NOT EXISTS yt_vision (
      email text NOT NULL,
      video_id text NOT NULL,
      title text NOT NULL DEFAULT '',
      channel text NOT NULL DEFAULT '',
      duration integer NOT NULL DEFAULT 0,
      model text NOT NULL DEFAULT '',
      saved_at timestamptz NOT NULL DEFAULT now(),
      data jsonb NOT NULL,
      PRIMARY KEY (email, video_id)
    )`,
  yt_recent: `CREATE TABLE IF NOT EXISTS yt_recent (
      email text PRIMARY KEY,
      items jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
  yt_quota: `CREATE TABLE IF NOT EXISTS yt_quota (
      email text NOT NULL,
      day text NOT NULL,
      used integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (email, day)
    )`,
};

let sql;
const ready = {};

export async function db(table) {
  // Vercel에서 연결할 때 이름 앞에 글자(예: STORAGE_)를 붙였어도 찾는다
  const key = ['DATABASE_URL', 'POSTGRES_URL'].find(k => process.env[k])
    || Object.keys(process.env).find(k => /_(DATABASE_URL|POSTGRES_URL)$/.test(k) && /^postgres(ql)?:\/\//.test(process.env[k]));
  const url = key && process.env[key];
  if (!url) throw new HttpError(503, '데이터베이스가 아직 연결되지 않았습니다. 관리자에게 문의해 주세요.', { noDb: true });
  sql ||= neon(url);
  ready[table] ||= sql.query(TABLES[table]).catch(e => { ready[table] = null; throw e; });
  await ready[table];
  return sql;
}
