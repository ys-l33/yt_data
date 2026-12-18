// 댓글 분류·요약과 종합 분석을 사이트 주인의 Claude API 키로 처리한다 (키는 서버 환경 변수에만 있다)
import Anthropic from '@anthropic-ai/sdk';
import { handle, json, readJson, env, HttpError } from './_lib/http.js';
import { requireUser } from './_lib/auth.js';
import { BATCH_SYSTEM, BATCH_SCHEMA, SUMMARY_SYSTEM, SUMMARY_SCHEMA, OVERALL_SYSTEM, OVERALL_SCHEMA } from './_lib/prompts.js';

// fallback: 정책상 거절될 때 서버가 다른 모델로 이어서 답하게 하는 기능 (Haiku는 지원하지 않음)
const MODELS = {
  'claude-opus-5-5': { fallback: true },
  'claude-sonnet-5-5': { fallback: true },
  'claude-haiku-5-5': { fallback: false },
};

const str = (v, max) => String(v ?? '').slice(0, max);

function contextText(c = {}) {
  return [
    `영상 제목: ${str(c.title, 300)}`,
    `채널: ${str(c.channel, 200)}`,
    ...(c.keywords ? [`분석 기준 제품·브랜드 키워드: ${str(c.keywords, 300)}`] : []),
  ].join('\n');
}

// 작업마다 서버가 프롬프트를 만든다. 브라우저가 임의의 프롬프트를 보낼 수 없다.
const TASKS = {
  comments_batch: {
    system: BATCH_SYSTEM,
    schema: BATCH_SCHEMA,
    effort: 'low',
    build(input) {
      const comments = Array.isArray(input.comments) ? input.comments : [];
      if (!comments.length || comments.length > 100) throw new HttpError(400, '댓글은 한 번에 1~100개까지 보낼 수 있습니다.');
      const seen = (Array.isArray(input.seenAspects) ? input.seenAspects : []).slice(0, 60).map(s => str(s, 40));
      return `${contextText(input.context)}
${seen.length ? `이미 쓰인 속성 이름: ${seen.join(', ')}\n` : ''}
댓글 목록(JSON, i는 번호, t는 본문):
${JSON.stringify(comments.map((t, i) => ({ i, t: str(t, 10000) })))}`;
    },
  },
  comments_summary: {
    system: SUMMARY_SYSTEM,
    schema: SUMMARY_SCHEMA,
    effort: 'medium',
    build(input) {
      return `${contextText(input.context)}
영상 설명:
<description>
${str(input.description, 6000) || '(없음)'}
</description>

분석 결과:
${str(JSON.stringify(input.stats ?? {}, null, 1), 200_000)}`;
    },
  },
  overall: {
    system: OVERALL_SYSTEM,
    schema: OVERALL_SCHEMA,
    effort: 'medium',
    build(input) {
      return `${contextText(input.context)}
영상 설명:
<description>
${str(input.description, 6000) || '(없음)'}
</description>

(1) 영상 자체 분석 결과:
${input.video ? str(JSON.stringify(input.video, null, 1), 200_000) : '(없음: 영상 분석을 하지 않았거나 실패했습니다. 영상 제목과 설명, 댓글만으로 판단하세요.)'}

(2) 댓글 분석 결과:
${str(JSON.stringify(input.comments ?? null, null, 1), 200_000)}`;
    },
  },
};

function explain(e) {
  if (e instanceof Anthropic.AuthenticationError) return [500, '서버의 Claude API 키가 올바르지 않습니다. 관리자에게 문의해 주세요.'];
  if (e instanceof Anthropic.PermissionDeniedError) return [400, '서버의 Claude API 키로는 이 모델을 쓸 수 없습니다. 다른 모델을 골라 보세요.'];
  if (e instanceof Anthropic.PaymentRequiredError || /credit balance/i.test(e.message)) return [402, 'Claude 크레딧이 부족합니다. 관리자에게 충전을 요청해 주세요.'];
  if (e instanceof Anthropic.RateLimitError) return [429, 'Claude API 사용량 제한에 걸렸습니다. 1분쯤 뒤에 다시 시도해 주세요.'];
  if (e instanceof Anthropic.APIConnectionError) return [502, 'Claude API에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.'];
  if (e instanceof Anthropic.APIError) return [502, `Claude API 오류 (${e.status ?? '-'}) ${e.message}`];
  return null;
}

export const POST = handle(async request => {
  await requireUser(request);
  const { task, model: modelId, input } = await readJson(request, 2_000_000);
  const t = TASKS[task];
  if (!t) throw new HttpError(400, '알 수 없는 작업입니다.');
  const model = MODELS[modelId];
  if (!model) throw new HttpError(400, '지원하지 않는 모델입니다.');
  const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') });
  const params = {
    model: modelId,
    max_tokens: 16000,
    system: t.system,
    messages: [{ role: 'user', content: t.build(input || {}) }],
    output_config: { effort: t.effort, format: { type: 'json_schema', schema: t.schema } },
  };
  let res;
  try {
    res = model.fallback
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal: request.signal })
      : await client.messages.create(params, { signal: request.signal });
  } catch (e) {
    const known = explain(e);
    if (!known) throw e;
    console.error(e);
    throw new HttpError(...known);
  }
  if (res.stop_reason === 'refusal') throw new HttpError(422, 'AI가 이 요청의 분석을 거절했습니다.');
  if (res.stop_reason === 'max_tokens') throw new HttpError(502, 'AI 응답이 너무 길어 잘렸습니다.');
  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'AI 응답을 읽지 못했습니다. 다시 시도해 주세요.');
  }
  const u = res.usage || {};
  return json(200, {
    data,
    model: res.model,
    usage: { in: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), out: u.output_tokens || 0 },
  });
});
