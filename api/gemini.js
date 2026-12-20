// 유튜브 영상 자체(장면, 화면 속 글자, 말하는 내용)를 사이트 주인의 Gemini API 키로 분석한다.
// 영상 분석은 몇 분씩 걸릴 수 있어 서버 함수 시간 제한에 걸리지 않도록 Gemini의 백그라운드 실행(Interactions API)을 먼저 쓴다.
// 이 키에서 Interactions API를 쓸 수 없으면(404) 일반 generateContent로 바로 분석한다. 이때는 서버 시간 제한(약 5분) 안에 끝나야 한다.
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
// SDK 기본 주소는 v1이다. 키나 기능에 따라 v1beta에만 있는 경우가 있어 404면 v1beta로도 시도한다.
const VERSIONS = ['v1', 'v1beta'];
const client = (apiVersion = 'v1') => new GoogleGenAI({ apiKey: env('GEMINI_API_KEY'), apiVersion, httpOptions: { timeout: 60_000 } });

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

let interactionsUnavailable = false; // 한 번 404가 나면 같은 서버 인스턴스에서는 바로 generateContent로 간다

// 백그라운드 실행이 시작되면 { version, it }, generateContent로 바로 끝나면 Response를 돌려준다
async function start({ videoId, title }) {
  if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new HttpError(400, '영상 ID가 올바르지 않습니다.');
  if (!interactionsUnavailable) {
    let lastError;
    outer: for (const version of VERSIONS) {
      for (const model of modelCandidates()) {
        try {
          return { version, it: await createWith(client(version), model, videoId, title) };
        } catch (e) {
          lastError = e;
          if (e?.status !== 404) break outer;
          console.warn(`Gemini ${version} 모델 ${model}을(를) 쓸 수 없어 다음 후보로 넘어갑니다: ${e?.message}`);
        }
      }
    }
    if (lastError?.status !== 404) throw explain(lastError);
    console.warn('Interactions API를 쓸 수 없어 generateContent로 분석합니다.');
    interactionsUnavailable = true;
  }
  let lastError;
  for (const version of VERSIONS) {
    try {
      return await generate(client(version), videoId, title);
    } catch (e) {
      lastError = e;
      if (!e?.notFound) throw e;
    }
  }
  throw lastError;
}

// 이 키로 generateContent를 쓸 수 있는 모델 중 영상 분석에 맞는 것을 고른다 (빠른 flash 우선, 최신 버전 우선)
async function pickModels(ai) {
  const names = [];
  try {
    const pager = await ai.models.list({ config: { pageSize: 200 } });
    for await (const m of pager) {
      if (m.supportedActions && !m.supportedActions.includes('generateContent')) continue;
      names.push(String(m.name || '').replace(/^models\//, ''));
    }
  } catch (e) {
    console.warn('모델 목록을 가져오지 못했습니다', e?.message);
  }
  const usable = names.filter(n => /^gemini-/.test(n) && !/lite|tts|image|live|embed|audio|robotics|nano|banana|veo|imagen|aqa|computer|learnlm|gemma/i.test(n));
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const score = n => (/flash/.test(n) ? 2 : /pro/.test(n) ? 1 : 0) * 100 + ver(n) * 10 - (/preview|exp/.test(n) ? 5 : 0) + (/latest/.test(n) ? 1 : 0);
  usable.sort((a, b) => score(b) - score(a));
  return { all: names, ordered: [...new Set([process.env.GEMINI_MODEL?.trim(), ...usable.slice(0, 3)].filter(Boolean))] };
}

async function generate(ai, videoId, title) {
  const { all, ordered } = await pickModels(ai);
  if (!ordered.length) throw Object.assign(new HttpError(502, `이 Gemini API 키로 쓸 수 있는 영상 분석 모델을 찾지 못했습니다. Google AI Studio에서 키와 프로젝트를 확인해 주세요.${all.length ? ` (쓸 수 있는 모델: ${all.slice(0, 15).join(', ')})` : ''}`), { notFound: true });
  let lastError;
  for (const model of ordered) {
    try {
      const res = await ai.models.generateContent({
        model,
        contents: [{
          role: 'user',
          parts: [
            { fileData: { fileUri: `https://www.youtube.com/watch?v=${videoId}`, mimeType: 'video/*' } },
            { text: `영상 제목: ${String(title || '').slice(0, 300)}\n이 영상을 분석해 주세요.` },
          ],
        }],
        config: {
          systemInstruction: VIDEO_SYSTEM,
          responseMimeType: 'application/json',
          responseJsonSchema: VIDEO_SCHEMA,
          mediaResolution: 'MEDIA_RESOLUTION_LOW', // 서버 시간 제한 안에 끝나도록 화면을 낮은 해상도로 본다
          httpOptions: { timeout: 270_000 },
        },
      });
      let data;
      try {
        data = JSON.parse(res.text || '');
      } catch {
        throw new HttpError(502, 'Gemini 응답을 읽지 못했습니다. 다시 시도해 주세요.');
      }
      const u = res.usageMetadata || {};
      return json(200, { data, model, usage: { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      lastError = e;
      if (e?.status !== 404) break;
      console.warn(`generateContent: 모델 ${model}을(를) 쓸 수 없습니다: ${e?.message}`);
    }
  }
  if (lastError?.status === 404) throw Object.assign(new HttpError(502, `Gemini 모델을 찾지 못했습니다(404). 시도한 모델: ${ordered.join(', ')}. (Gemini 응답: ${String(lastError?.message || '').slice(0, 200)})`), { notFound: true });
  if (/deadline|timed? ?out|abort/i.test(String(lastError?.message)) || lastError?.name === 'AbortError') throw new HttpError(504, '영상이 길어 서버 처리 시간(약 5분) 안에 분석을 끝내지 못했습니다. 더 짧은 영상으로 시도해 주세요.');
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

async function result(version, it) {
  const ai = client(version);
  if (PENDING.has(it.status)) return json(200, { pending: true, id: `${version}~${it.id}`, status: it.status });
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
  if (body.id === undefined) {
    const started = await start(body);
    return started instanceof Response ? started : result(started.version, started.it); // generateContent는 결과가 바로 온다
  }

  // id는 "주소버전~작업ID" 모양이다
  const m = String(body.id).match(/^(v1|v1beta)~([\w./-]{1,300})$/);
  if (!m) throw new HttpError(400, '분석 ID가 올바르지 않습니다.');
  const [, version, id] = m;
  const ai = client(version);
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
  return result(version, it);
});
