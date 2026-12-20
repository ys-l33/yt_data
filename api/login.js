import { handle, json, readJson } from './_lib/http.js';
import { verifyGoogleCredential, isAllowed, sessionCookie } from './_lib/auth.js';

export const POST = handle(async request => {
  const { credential } = await readJson(request, 20_000);
  const user = await verifyGoogleCredential(credential);
  // 누구나 로그인할 수 있다. AI 리포트를 쓸 수 있는지(ai)만 따로 알려 준다.
  return json(200, { user: { ...user, ai: isAllowed(user.email) } }, { 'set-cookie': await sessionCookie(user) });
});
