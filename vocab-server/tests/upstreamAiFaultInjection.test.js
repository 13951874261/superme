const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const { chatCompletions } = require('../services/openaiCompatLlm');
const ascensionFallback = require('../services/ascensionFallback');
const {
  assertDifyWorkflowSucceeded,
  createDifyStreamAnswerCollector,
  sanitizeUpstreamErrorMessage,
  mapGenreToDify,
} = require('../services/difyResponseGuard');
const insightSpeakProxy = require('../services/insightSpeakProxy');
const dailyPackService = require('../services/dailyPackService');

test('用例1: openaiCompatLlm 在空 Key 或占位符 Key 下快速失败且不发网络请求', async () => {
  const savedEnv = {
    LLM_API_KEY: process.env.LLM_API_KEY,
    LISTEN_LLM_API_KEY: process.env.LISTEN_LLM_API_KEY,
    VOCAB_MATRIX_LLM_API_KEY: process.env.VOCAB_MATRIX_LLM_API_KEY,
    WRITE_GOVERNANCE_LLM_KEY: process.env.WRITE_GOVERNANCE_LLM_KEY,
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  try {
    for (const badKey of ['', '   ', 'sk-aow2api-your-custom-key']) {
      const t0 = Date.now();
      await assert.rejects(
        () => chatCompletions({ messages: [{ role: 'user', content: 'hi' }], apiKey: badKey }),
        (err) => err.errorCode === 'LLM_CONFIG_INVALID' && err.statusCode === 503,
      );
      assert.ok(Date.now() - t0 < 50, '无有效 Key 必须在 50ms 内本地快速失败');
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('用例2: ascensionFallback.js 无乱码问号且提示词/默认值输出合法中文 5 层结构', () => {
  const src = fs.readFileSync(path.join(__dirname, '../services/ascensionFallback.js'), 'utf8');
  assert.doesNotMatch(src, /\?{3,}/, 'ascensionFallback.js 不得包含连续问号乱码');
  const sys = ascensionFallback.buildSystemPrompt();
  const usr = ascensionFallback.buildUserPrompt({ event_text: '测试事件', layers: [{ why: '表因' }] });
  assert.match(sys, /五层因果推演/);
  assert.match(usr, /测试事件/);
  const norm = ascensionFallback.normalizeResult({});
  assert.equal(norm.layer_feedback.length, 5);
  assert.equal(norm.layer_feedback[0].verdict, '待深化');
});

test('用例3: assertDifyWorkflowSucceeded 拦截 HTTP 200 + status=failed 且脱敏堆栈', () => {
  const payload = {
    data: {
      status: 'failed',
      error: 'PluginInvokeError: 503 [429] The usage limit has been reached\nTraceback (most recent call last): ...',
    },
  };
  assert.throws(
    () => assertDifyWorkflowSucceeded(payload, '语法润色'),
    (err) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.errorCode, 'DIFY_WORKFLOW_FAILED');
      assert.doesNotMatch(err.message, /Traceback|PluginInvokeError/);
      assert.match(err.message, /限流/);
      return true;
    },
  );
  assert.match(sanitizeUpstreamErrorMessage('LLM HTTP 401: {"error":"API key required"}'), /鉴权|401/);
  assert.doesNotMatch(sanitizeUpstreamErrorMessage('Unexpected end of JSON input'), /Unexpected end of JSON/);
});

test('用例4: SSE 流采集器绝不误捕 Start 节点入参 Prompt，且在流失败时显式报错', () => {
  const collector = createDifyStreamAnswerCollector({
    mergeAnswer: (prev, next) => `${prev}${next}`,
  });
  collector.processLine(`data: ${JSON.stringify({
    event: 'node_finished',
    data: { node_type: 'start', outputs: { theme: '【任务生成模式】请针对体制内公文生成任务。' } },
  })}`);
  collector.processLine(`data: ${JSON.stringify({
    event: 'workflow_finished',
    data: { status: 'failed', error: 'PluginInvokeError: 429 rate limit' },
  })}`);
  assert.throws(
    () => collector.finalize(),
    (err) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.errorCode, 'DIFY_STREAM_FAILED');
      assert.doesNotMatch(err.message, /【任务生成模式】|PluginInvokeError/);
      return true;
    },
  );

  const okCollector = createDifyStreamAnswerCollector({
    mergeAnswer: (prev, next) => `${prev}${next}`,
  });
  okCollector.processLine(`data: ${JSON.stringify({
    event: 'node_finished',
    data: { node_type: 'start', outputs: { theme: '【任务生成模式】' } },
  })}`);
  okCollector.processLine(`data: ${JSON.stringify({
    event: 'workflow_finished',
    data: { status: 'succeeded', outputs: { result: '正式输出正文' } },
  })}`);
  assert.equal(okCollector.finalize(), '正式输出正文');
});

test('用例5: insightSpeakProxy 剥离 <think> 伪 JSON 并拦截 workflow failed', async () => {
  const raw = '<think>{"score": 1, "fake": true}</think>\n```json\n{"score":85,"critique":"清晰","framework_analysis":"总分总","revised_version":"改写稿"}\n```';
  const parsed = insightSpeakProxy.parseSpeakResult(raw);
  assert.equal(parsed.score, 85);
  assert.equal(parsed.critique, '清晰');

  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ data: { status: 'failed', error: 'PluginInvokeError: timeout' } }),
  });
  try {
    await assert.rejects(
      () => insightSpeakProxy.runDifyWorkflow({ apiKey: 'test-key', baseUrl: 'https://dify.example/v1', inputs: {}, userId: 'u1' }),
      (err) => err.statusCode === 502 && err.errorCode === 'DIFY_WORKFLOW_FAILED' && !/PluginInvokeError/.test(err.message),
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('用例6: dailyPackService 对空输出/failed/库内残缺 JSON 友好脱敏不抛 SyntaxError', async () => {
  const originalFetch = global.fetch;
  const prevKey = process.env.DIFY_WAKEUP_API_KEY;
  process.env.DIFY_WAKEUP_API_KEY = 'test-key';
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ data: { status: 'succeeded', outputs: {} } }),
  });
  try {
    await assert.rejects(
      () => dailyPackService.callWakeupWorkflow({ theme: '谈判', userId: 'lnder' }),
      (err) => /今日唤醒返回格式异常/.test(err.message) && !/Unexpected end of JSON|LLM did not return JSON/.test(err.message),
    );
  } finally {
    global.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.DIFY_WAKEUP_API_KEY;
    else process.env.DIFY_WAKEUP_API_KEY = prevKey;
  }

  const serialized = dailyPackService.serializeDailyPack({
    pack_date: '2026-12-30',
    theme: '商务谈判',
    status: 'ready',
    source: 'cron',
    error_message: null,
    wakeup_json: '{"broken',
    flaw_vocab_json: null,
  }, '商务谈判');
  assert.equal(serialized.status, 'failed');
  assert.match(serialized.errorMessage, /缓存格式异常/);
});

test('用例7: server.js 契约检查：移除 grammar-polish 假 200 与 ascension 问号乱码', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.ok(!serverSrc.includes('未获取到润色结果，请检查工作流配置。'), '不得保留 grammar-polish 假 200 文案');
  const ascStart = serverSrc.indexOf("app.post('/api/game-theory/ascension'");
  const ascBlock = serverSrc.slice(ascStart, ascStart + 4500);
  assert.ok(ascStart >= 0, '必须存在 ascension 路由');
  assert.ok(!ascBlock.includes('????????????'), 'ascension 路由不得保留乱码错误文案');
  assert.match(ascBlock, /assertDifyWorkflowSucceeded/);
});

test('用例8: mapGenreToDify 映射扩展体裁枚举且 server.js 两处长文入参调用并保留原始缓存键', () => {
  assert.equal(mapGenreToDify('report'), 'reading');
  assert.equal(mapGenreToDify('email'), 'reading');
  assert.equal(mapGenreToDify('negotiation'), 'meeting');
  assert.equal(mapGenreToDify('presentation'), 'meeting');
  assert.equal(mapGenreToDify('news'), 'news');
  assert.equal(mapGenreToDify('podcast'), 'podcast');
  assert.equal(mapGenreToDify('meeting'), 'meeting');
  assert.equal(mapGenreToDify('reading'), 'reading');
  assert.equal(mapGenreToDify('unknown_genre'), 'meeting');

  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /genre:\s*mapGenreToDify\(inputs\?\.genre\)/);
  assert.match(serverSrc, /genre:\s*mapGenreToDify\(genre\)/);
  assert.match(serverSrc, /genre:\s*genre\s*\|\|\s*'meeting'/);
});

test('用例9: /api/material/process-and-extract 具备 think 剥离、parseVocabFromRaw 解析与本地 LLM 兜底', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = serverSrc.indexOf("app.post('/api/material/process-and-extract'");
  assert.ok(start >= 0, '必须存在 /api/material/process-and-extract 路由');
  const block = serverSrc.slice(start, start + 18000);
  assert.match(block, /stripThinkTags\(rawExtracted\)/);
  assert.match(block, /dailyListenPreGenerateService\.parseVocabFromRaw\(cleanedRaw\)/);
  assert.match(block, /extractVocabFallback\(articleText,\s*'B2',\s*'reading',\s*'5',\s*topic\)/);
});
