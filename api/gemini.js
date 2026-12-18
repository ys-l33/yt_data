// 유튜브 영상 자체(장면, 화면 속 글자, 말하는 내용)를 사이트 주인의 Gemini API 키로 분석한다
import { GoogleGenAI } from '@google/genai';
import { handle, json, readJson, env, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { VIDEO_SYSTEM, VIDEO_SCHEMA } from './_lib/prompts.js';

export const POST = handle(async request => {
  await requireUser(request);
  const { videoId, title } = await readJson(request, 10_000);
  if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new HttpError(400, '영상 ID가 올바르지 않습니다.');
  const model = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
  const ai = new GoogleGenAI({ apiKey: env('GEMINI_API_KEY'), httpOptions: { timeout: 280_000 } });
  let interaction;
  try {
    interaction = await ai.interactions.create({
      model,
      system_instruction: VIDEO_SYSTEM,
      input: [
        { type: 'text', text: `영상 제목: ${String(title || '').slice(0, 300)}\n이 영상을 분석해 주세요.` },
        { type: 'video', uri: `https://www.youtube.com/watch?v=${videoId}` },
      ],
      response_format: { type: 'text', mime_type: 'application/json', schema: VIDEO_SCHEMA },
      generation_config: { thinking_level: 'low' },
      store: false,
    });
  } catch (e) {
    console.error(e);
    const status = e?.status;
    if (status === 400) throw new HttpError(422, 'Gemini가 이 영상을 열지 못했습니다. 공개 영상인지, 연령 제한·회원 전용 영상이 아닌지 확인해 주세요.');
    if (status === 401 || status === 403) throw new HttpError(500, '서버의 Gemini API 키가 올바르지 않습니다. 관리자에게 문의해 주세요.');
    if (status === 429) throw new HttpError(429, 'Gemini 사용량 제한에 걸렸습니다. 잠시 후 다시 시도해 주세요.');
    throw new HttpError(502, `Gemini 오류${status ? ` (${status})` : ''}: ${e?.message || '알 수 없는 오류'}`);
  }
  let data;
  try {
    data = JSON.parse(interaction.output_text || '');
  } catch {
    throw new HttpError(502, 'Gemini 응답을 읽지 못했습니다. 다시 시도해 주세요.');
  }
  const u = interaction.usage || {};
  return json(200, { data, model, usage: { in: u.total_input_tokens || 0, out: u.total_output_tokens || 0 } });
});
