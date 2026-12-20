// 유튜브 영상 자체(장면, 화면 속 글자, 말하는 내용)를 사이트 주인의 Gemini API 키로 분석한다.
// 영상 분석은 몇 분씩 걸릴 수 있어 서버 함수 시간 제한에 걸리지 않도록 Gemini의 백그라운드 실행을 쓴다.
//   { videoId, title } → 분석 시작, { id } 를 돌려준다
//   { id }             → 진행 상태 확인. 끝났으면 결과를 돌려주고 Gemini에 저장된 기록을 지운다
//   { id, cancel }     → 분석 중지
import { GoogleGenAI } from '@google/genai';
import { handle, json, readJson, env, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { VIDEO_SYSTEM, VIDEO_SCHEMA } from './_lib/prompts.js';

const PENDING = new Set(['queued', 'in_progress']);
// 이 키로 쓸 수 없는 모델(404)이면 다음 후보로 넘어간다. GEMINI_MODEL을 정해 두면 그것부터 시도한다.
const FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-flash-latest'];
const modelCandidates = () => [...new Set([process.env.GEMINI_MODEL?.trim(), ...FALLBACK_MODELS].filter(Boolean))];
const client = () => new GoogleGenAI({ apiKey: env('GEMINI_API_KEY'), httpOptions: { timeout: 60_000 } });

function explain(e) {
  console.error(e);
  const status = e?.status;
  if (status === 400) return new HttpError(422, 'Gemini가 이 영상을 열지 못했습니다. 공개 영상인지, 연령 제한·회원 전용 영상이 아닌지 확인해 주세요.');
  if (status === 401 || status === 403) return new HttpError(500, '서버의 Gemini API 키가 올바르지 않습니다. 관리자에게 문의해 주세요.');
  if (status === 404) return new HttpError(502, `Gemini가 요청한 모델이나 기능을 찾지 못했습니다(404). 시도한 모델: ${modelCandidates().join(', ')}. 관리자에게 GEMINI_MODEL 설정을 확인해 달라고 요청해 주세요. (Gemini 응답: ${String(e?.message || '').slice(0, 300)})`);
  if (status === 429) return new HttpError(429, 'Gemini 사용량 제한에 걸렸습니다. 1분쯤 뒤에 다시 시도해 주세요. 계속 반복되면 Google AI Studio에서 결제(유료 등급)를 연결해야 할 수 있습니다.');
  if (status >= 500) return new HttpError(502, `Gemini 서버가 일시적으로 응답하지 않습니다 (${status}). 잠시 후 다시 시도해 주세요.`);
  return new HttpError(502, `Gemini 오류${status ? ` (${status})` : ''}: ${e?.message || '알 수 없는 오류'}`);
}

async function start(ai, { videoId, title }) {
  if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new HttpError(400, '영상 ID가 올바르지 않습니다.');
  let lastError;
  for (const model of modelCandidates()) {
    try {
      return await createWith(ai, model, videoId, title);
    } catch (e) {
      lastError = e;
      if (e?.status !== 404) break;
      console.warn(`Gemini 모델 ${model}을(를) 쓸 수 없어 다음 후보로 넘어갑니다: ${e?.message}`);
    }
  }
  throw explain(lastError);
}

function createWith(ai, model, videoId, title) {
  return ai.interactions.create({
      model,
      system_instruction: VIDEO_SYSTEM,
      input: [
        { type: 'text', text: `영상 제목: ${String(title || '').slice(0, 300)}\n이 영상을 분석해 주세요.` },
        { type: 'video', uri: `https://www.youtube.com/watch?v=${videoId}` },
      ],
      response_format: { type: 'text', mime_type: 'application/json', schema: VIDEO_SCHEMA },
      generation_config: { thinking_level: 'low' },
      background: true,
      store: true, // 백그라운드 실행은 결과를 저장해 두었다가 꺼내 가는 방식이다. 결과를 읽은 뒤 지운다.
    });
}

async function result(ai, it) {
  if (PENDING.has(it.status)) return json(200, { pending: true, id: it.id, status: it.status });
  await ai.interactions.delete(it.id).catch(() => {}); // 기록 정리 (실패해도 결과에는 영향 없음)
  if (it.status !== 'completed') {
    const why = it.errors?.[0]?.message;
    throw new HttpError(502, `Gemini가 영상 분석을 끝내지 못했습니다 (${it.status})${why ? `: ${why}` : ''}. 다시 시도해 보세요.`);
  }
  let data;
  try {
    data = JSON.parse(it.output_text || '');
  } catch {
    throw new HttpError(502, 'Gemini 응답을 읽지 못했습니다. 다시 시도해 주세요.');
  }
  const u = it.usage || {};
  return json(200, { data, model: it.model || modelCandidates()[0], usage: { in: u.total_input_tokens || 0, out: u.total_output_tokens || 0 } });
}

export const POST = handle(async request => {
  await requireUser(request);
  const body = await readJson(request, 10_000);
  const ai = client();
  if (body.id === undefined) return result(ai, await start(ai, body));

  const id = String(body.id);
  if (!/^[\w./-]{1,300}$/.test(id)) throw new HttpError(400, '분석 ID가 올바르지 않습니다.');
  if (body.cancel) {
    await ai.interactions.cancel(id).catch(() => {});
    await ai.interactions.delete(id).catch(() => {});
    return json(200, { cancelled: true });
  }
  let it;
  try {
    it = await ai.interactions.get(id);
  } catch (e) {
    throw explain(e);
  }
  return result(ai, it);
});
