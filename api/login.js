import { handle, json, readJson, HttpError } from './_lib/http.js';
import { verifyGoogleCredential, isAllowed, sessionCookie } from './_lib/auth.js';

export const POST = handle(async request => {
  const { credential } = await readJson(request, 20_000);
  const user = await verifyGoogleCredential(credential);
  if (!isAllowed(user.email)) throw new HttpError(403, `${user.email} 계정은 아직 허용되지 않았습니다. 관리자에게 이메일 추가를 요청해 주세요.`);
  return json(200, { user }, { 'set-cookie': await sessionCookie(user) });
});
