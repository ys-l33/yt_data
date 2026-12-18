// 구글 로그인 + 허용 목록(ALLOWED_EMAILS)에 있는 팀원만 들어오게 한다.
// 데이터베이스 없이, 로그인하면 서명한 쿠키(7일)를 발급하고 요청마다 허용 목록을 다시 확인한다.
import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import { HttpError, env } from './http.js';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const COOKIE = 'ytp_session';
const MAX_AGE = 7 * 24 * 3600;
const LOGIN = { login: true }; // 브라우저가 로그인 화면을 띄우라는 표시

// 쉼표나 줄바꿈으로 구분. "@회사도메인.com"처럼 쓰면 그 도메인 전체를 허용한다.
export function isAllowed(email) {
  const e = String(email || '').toLowerCase();
  if (!e) return false;
  return env('ALLOWED_EMAILS')
    .split(/[,\s]+/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
    .some(x => (x.startsWith('@') ? e.endsWith(x) : x === e));
}

export async function verifyGoogleCredential(credential) {
  if (typeof credential !== 'string' || !credential) throw new HttpError(400, '로그인 정보가 없습니다.');
  let payload;
  try {
    ({ payload } = await jwtVerify(credential, GOOGLE_JWKS, {
      issuer: ['accounts.google.com', 'https://accounts.google.com'],
      audience: env('GOOGLE_CLIENT_ID'),
    }));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(401, '구글 로그인 확인에 실패했습니다. 다시 시도해 주세요.');
  }
  if (!payload.email || payload.email_verified !== true) throw new HttpError(403, '이메일 인증이 끝난 구글 계정만 로그인할 수 있습니다.');
  return { email: payload.email, name: payload.name || '', picture: payload.picture || '' };
}

const secret = () => {
  const s = env('SESSION_SECRET');
  if (s.length < 32) throw new HttpError(500, 'SESSION_SECRET은 32자 이상이어야 합니다.');
  return new TextEncoder().encode(s);
};

export async function sessionCookie(user) {
  const token = await new SignJWT({ email: user.email, name: user.name, picture: user.picture })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${MAX_AGE}s`)
    .sign(secret());
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${MAX_AGE}`;
}

export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export async function requireUser(request) {
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) throw new HttpError(401, '로그인이 필요합니다.', LOGIN);
  let payload;
  try {
    ({ payload } = await jwtVerify(m[1], secret(), { algorithms: ['HS256'] }));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(401, '로그인이 만료되었습니다. 다시 로그인해 주세요.', LOGIN);
  }
  // 허용 목록에서 빠진 사람은 쿠키가 남아 있어도 바로 막힌다
  if (!isAllowed(payload.email)) throw new HttpError(403, '접근이 허용되지 않은 계정입니다. 관리자에게 문의해 주세요.', LOGIN);
  return { email: payload.email, name: payload.name || '', picture: payload.picture || '' };
}
