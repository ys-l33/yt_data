// 모든 API 함수가 같이 쓰는 응답·오류 처리
export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export async function readJson(request, maxBytes = 1_000_000) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, '요청 데이터가 너무 큽니다.');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new HttpError(400, '잘못된 요청입니다.');
  }
}

// 다른 사이트에서 로그인 쿠키를 이용해 요청하지 못하게 출처를 확인한다
export function checkOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return;
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (new URL(origin).host !== host) throw new HttpError(403, '허용되지 않은 요청입니다.');
}

export function env(name) {
  const v = process.env[name];
  if (!v) throw new HttpError(500, `서버 설정이 끝나지 않았습니다. Vercel 환경 변수 ${name}을(를) 넣어 주세요.`);
  return v;
}

export const handle = fn => async request => {
  try {
    if (request.method === 'POST') checkOrigin(request);
    return await fn(request);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message, ...e.extra });
    console.error(e);
    return json(500, { error: '서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' });
  }
};
