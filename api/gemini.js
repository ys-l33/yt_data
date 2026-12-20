// 유튜브 영상 자체(장면, 화면 속 글자, 말하는 내용)를 사이트 주인의 Gemini API 키로 분석한다.
// 영상 분석은 몇 분씩 걸릴 수 있어 서버 함수 시간 제한에 걸리지 않도록 Gemini의 백그라운드 실행(Interactions API)을 먼저 쓴다.
// 백그라운드 실행을 쓸 수 없는 키(무료 등급 등)면 바로 실행으로 분석한다(아래 STAGES 참고).
//   { videoId, title } → 분석 시작. 백그라운드면 { pending, id }, 바로 끝나면 결과를 돌려준다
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

// 무료 등급 키에서는 백그라운드 실행·결과 저장(store)이 안 될 수 있어 아래 순서로 시도한다. 성공한 방식은 같은 서버 인스턴스에서 기억해 둔다.
//   A. Interactions 백그라운드 실행 (유료 등급, 시간 제한 없음)
//   B. Interactions 바로 실행, 저장 안 함 (약 5분 안에 끝나야 함)
//   C. generateContent (약 5분 안에 끝나야 함)
// 모두 404면 텍스트만으로 키를 확인해 영상 문제인지 키 문제인지 알려 준다.
let preferred = null;
const notFound = e => e?.status === 404;
const prompt = title => `영상 제목: ${String(title || '').slice(0, 300)}\n이 영상을 분석해 주세요.`;
const youtube = videoId => `https://www.youtube.com/watch?v=${videoId}`;
const slowClient = version => new GoogleGenAI({ apiKey: env('GEMINI_API_KEY'), apiVersion: version, httpOptions: { timeout: 270_000 } });

function interact(ai, model, videoId, title, background) {
  return ai.interactions.create({
    model,
    system_instruction: VIDEO_SYSTEM,
    input: [
      { type: 'text', text: prompt(title) },
      { type: 'video', uri: youtube(videoId) },
    ],
    response_format: { type: 'text', mime_type: 'application/json', schema: VIDEO_SCHEMA },
    generation_config: { thinking_level: 'low' },
    background,
    store: background, // 백그라운드 실행은 결과를 저장해 두었다가 꺼내 가는 방식이다. 결과를 읽은 뒤 지운다.
  });
}

const STAGES = {
  async background(videoId, title, tried) {
    for (const version of VERSIONS) {
      for (const model of modelCandidates()) {
        try {
          return { version, it: await interact(client(version), model, videoId, title, true) };
        } catch (e) {
          if (!notFound(e)) throw e;
          tried.push(`백그라운드 ${version}/${model}`);
        }
      }
    }
    return null;
  },
  async direct(videoId, title, tried) {
    for (const version of ['v1beta', 'v1']) {
      for (const model of modelCandidates().slice(0, 2)) {
        try {
          const it = await interact(slowClient(version), model, videoId, title, false);
          return { version, it, stored: false };
        } catch (e) {
          if (!notFound(e)) throw e;
          tried.push(`바로 실행 ${version}/${model}`);
        }
      }
    }
    return null;
  },
  async generate(videoId, title, tried) {
    for (const version of ['v1beta', 'v1']) {
      const ai = slowClient(version);
      const { ordered } = await pickModels(ai);
      for (const model of ordered) {
        try {
          return await generateWith(ai, model, videoId, title);
        } catch (e) {
          if (!notFound(e)) throw e;
          tried.push(`generateContent ${version}/${model}`);
        }
      }
    }
    return null;
  },
};

// 백그라운드 실행이 시작되면 { version, it }, 바로 끝나면 Response를 돌려준다
async function start({ videoId, title }) {
  if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new HttpError(400, '영상 ID가 올바르지 않습니다.');
  const order = preferred ? [preferred, ...Object.keys(STAGES).filter(k => k !== preferred)] : Object.keys(STAGES);
  const tried = [];
  for (const stage of order) {
    let out;
    try {
      out = await STAGES[stage](videoId, title, tried);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw timeoutOr(e);
    }
    if (!out) continue;
    preferred = stage;
    console.log(`Gemini 영상 분석 방식: ${stage}`);
    return out;
  }
  console.warn('Gemini 404, 시도한 조합:', tried.join(' | '));
  throw await diagnose();
}

const timeoutOr = e => (/deadline|timed? ?out|abort/i.test(String(e?.message)) || e?.name === 'AbortError'
  ? new HttpError(504, '영상이 길어 서버 처리 시간(약 5분) 안에 분석을 끝내지 못했습니다. 더 짧은 영상으로 시도해 주세요.')
  : explain(e));

// 모든 방식이 404일 때: 영상 없이 텍스트만 보내 키와 모델이 정상인지 확인한다
async function diagnose() {
  const ai = client('v1beta');
  const { all, ordered } = await pickModels(ai);
  const model = ordered[0] || modelCandidates()[1];
  try {
    await ai.models.generateContent({ model, contents: '안녕이라고만 답해 줘.' });
  } catch (e) {
    return new HttpError(502, `Gemini API 키로 간단한 텍스트 요청도 실패했습니다(${e?.status || '오류'}: ${String(e?.message || '').slice(0, 160)}). Google AI Studio에서 키를 새로 만들어 Vercel의 GEMINI_API_KEY에 넣고 다시 배포해 주세요.${all.length ? '' : ' (이 키로 볼 수 있는 모델 목록도 비어 있습니다.)'}`);
  }
  return new HttpError(422, `Gemini 키와 모델(${model})은 정상인데, Gemini가 이 영상을 찾지 못했습니다(404). 공개 영상인지, 소리가 있는 영상인지 확인하고 다른 영상으로 시도해 보세요. 유튜브 영상 분석은 Gemini에서 아직 미리보기 기능이라 일부 영상은 열리지 않을 수 있습니다.`);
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
  const usable = names.filter(n => /^gemini-/.test(n) && !/tts|image|live|embed|audio|robotics|nano|banana|veo|imagen|aqa|computer|learnlm|gemma/i.test(n));
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const score = n => (/flash/.test(n) ? 2 : /pro/.test(n) ? 1 : 0) * 100 + ver(n) * 10 - (/lite/.test(n) ? 30 : 0) - (/preview|exp/.test(n) ? 5 : 0) + (/latest/.test(n) ? 1 : 0);
  usable.sort((a, b) => score(b) - score(a));
  const fallback = names.length ? [] : modelCandidates();
  return { all: names, ordered: [...new Set([process.env.GEMINI_MODEL?.trim(), ...usable.slice(0, 3), ...fallback].filter(Boolean))] };
}

async function generateWith(ai, model, videoId, title) {
  const res = await ai.models.generateContent({
    model,
    contents: [{
      role: 'user',
      parts: [
        { fileData: { fileUri: youtube(videoId) } }, // mimeType은 비워 둔다 (유튜브 주소는 Gemini가 알아서 처리)
        { text: prompt(title) },
      ],
    }],
    config: {
      systemInstruction: VIDEO_SYSTEM,
      responseMimeType: 'application/json',
      responseJsonSchema: VIDEO_SCHEMA,
      mediaResolution: 'MEDIA_RESOLUTION_LOW', // 서버 시간 제한 안에 끝나도록 화면을 낮은 해상도로 본다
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
}

async function result(version, it, stored = true) {
  const ai = client(version);
  if (PENDING.has(it.status)) return json(200, { pending: true, id: `${version}~${it.id}`, status: it.status });
  if (stored) await ai.interactions.delete(it.id).catch(() => {}); // 기록 정리 (실패해도 결과에는 영향 없음)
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
    return started instanceof Response ? started : result(started.version, started.it, started.stored !== false); // 바로 실행·generateContent는 결과가 바로 온다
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
