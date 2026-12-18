import { handle, json, env } from './_lib/http.js';

// 로그인 버튼을 그리는 데 필요한 공개 값만 돌려준다
export const GET = handle(async () => json(200, { googleClientId: env('GOOGLE_CLIENT_ID') }));
