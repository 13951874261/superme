const { chatCompletions, extractJsonObject, isUsableLlmKey } = require('./openaiCompatLlm');

const REQUEST_TIMEOUT_MS = 45000;

function buildSystemPrompt() {
  return `你是一位精通组织博弈与底层规律的顶级战略导师，负责评审用户的「五层因果推演（5-Why）」。
请逐层评估用户的因果链条是否由表象穿透至利益机制、制度约束与人性底层规律，并指出每一层的逻辑跃迁缺口。
必须严格返回合法 JSON，禁止输出 Markdown 代码围栏或额外说明：
{
  "is_passed": true,
  "depth_score": 0,
  "layer_feedback": [
    {"level": 1, "verdict": "层评结论", "gap": "具体逻辑缺口与追问方向"}
  ],
  "ultimate_law": "穿透至底层的核心规律",
  "suggestion": "下一步可落地的认知升级建议"
}
要求：depth_score 为 0-100 的整数；layer_feedback 必须完整包含 5 层评审（level 1 到 5）。`;
}

function buildUserPrompt(input) {
  const layers = Array.isArray(input.layers) ? input.layers : [];
  return [
    `【核心事件】${String(input.event_text || '')}`,
    `【推演维度】${String(input.dimension || 'structure')}`,
    `【场景类型】${String(input.scene_type || 'corp_clash')}`,
    `【博弈模型】${String(input.game_model || 'prisoner_dilemma')}`,
    `【用户画像】${String(input.user_current_profile || '')}`,
    '【五层因果链】',
    ...layers.map((layer, index) => `Why-${index + 1}: ${String(layer?.why || '')}`),
  ].join('\n');
}

async function callLLM(systemPrompt, userPrompt, apiKey) {
  const data = await chatCompletions({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.2,
    timeoutMs: REQUEST_TIMEOUT_MS,
    apiKey,
  });
  return extractJsonObject(data?.choices?.[0]?.message?.content || '');
}

function normalizeResult(raw) {
  const feedback = Array.isArray(raw?.layer_feedback) ? raw.layer_feedback : [];
  const score = Math.max(0, Math.min(100, Math.round(Number(raw?.depth_score) || 0)));
  return {
    is_passed: Boolean(raw?.is_passed) && score >= 60,
    depth_score: score,
    layer_feedback: Array.from({ length: 5 }, (_, index) => {
      const item = feedback[index] || {};
      return {
        level: index + 1,
        verdict: String(item.verdict || '待深化'),
        gap: String(item.gap || '该层因果仍停留在现象描述，建议继续追问背后的利益激励与约束条件'),
      };
    }),
    ultimate_law: String(raw?.ultimate_law || ''),
    suggestion: String(raw?.suggestion || ''),
  };
}

async function analyzeAscension(input, apiKey) {
  if (!isUsableLlmKey(apiKey)) {
    const err = new Error('Server missing ASCENSION_LLM_API_KEY');
    err.statusCode = 503;
    err.errorCode = 'LLM_CONFIG_INVALID';
    throw err;
  }
  const raw = await callLLM(buildSystemPrompt(), buildUserPrompt(input), apiKey);
  return normalizeResult(raw);
}

module.exports = { analyzeAscension, normalizeResult, buildSystemPrompt, buildUserPrompt };
