const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const upstreamAiClient = require('../services/upstreamAiClient');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test.beforeEach(() => {
  upstreamAiClient.resetAll();
  delete process.env.ENABLE_AI_BULKHEAD;
  delete process.env.ENABLE_AI_CIRCUIT_BREAKER;
});

test('用例1: 双池舱壁隔离 — background 池占满不阻塞 realtime 池', async () => {
  const bgCfg = { maxConcurrency: 2, maxQueue: 2, queueTimeoutMs: 500 };
  const rtCfg = { maxConcurrency: 2, maxQueue: 2, queueTimeoutMs: 500 };

  const bg1 = upstreamAiClient.runWithResilience({
    channel: 'dify:bg-1',
    pool: 'background',
    bulkheadConfig: bgCfg,
    fn: async () => { await sleep(220); return 'bg1'; },
  });
  const bg2 = upstreamAiClient.runWithResilience({
    channel: 'dify:bg-2',
    pool: 'background',
    bulkheadConfig: bgCfg,
    fn: async () => { await sleep(220); return 'bg2'; },
  });

  await sleep(15);
  const t0 = Date.now();
  const rtRes = await upstreamAiClient.runWithResilience({
    channel: 'dify:rt-1',
    pool: 'realtime',
    bulkheadConfig: rtCfg,
    fn: async () => { await sleep(10); return 'rt-ok'; },
  });
  const elapsed = Date.now() - t0;

  assert.equal(rtRes, 'rt-ok');
  assert.ok(elapsed < 80, `realtime 不得被 background 阻塞，实际耗时 ${elapsed}ms`);

  const snap = upstreamAiClient.getHealthSnapshot();
  assert.equal(snap.pools.background.active, 2);

  assert.deepEqual(await Promise.all([bg1, bg2]), ['bg1', 'bg2']);
});

test('用例2: 舱壁队满立即拒绝并返回 503 AI_BULKHEAD_REJECTED', async () => {
  const cfg = { maxConcurrency: 1, maxQueue: 1, queueTimeoutMs: 500 };
  const p1 = upstreamAiClient.runWithResilience({
    channel: 'dify:bh-1',
    pool: 'realtime',
    bulkheadConfig: cfg,
    fn: async () => { await sleep(120); return 'p1'; },
  });
  const p2 = upstreamAiClient.runWithResilience({
    channel: 'dify:bh-2',
    pool: 'realtime',
    bulkheadConfig: cfg,
    fn: async () => 'p2',
  });

  await assert.rejects(
    () => upstreamAiClient.runWithResilience({
      channel: 'dify:bh-3',
      pool: 'realtime',
      bulkheadConfig: cfg,
      fn: async () => 'p3',
    }),
    (err) => err.statusCode === 503 && err.errorCode === 'AI_BULKHEAD_REJECTED',
  );

  assert.deepEqual(await Promise.all([p1, p2]), ['p1', 'p2']);
  assert.equal(upstreamAiClient.getHealthSnapshot().pools.realtime.rejected, 1);
});

test('用例3: 429 连续 3 次触发短熔断，冷却后半开探针自愈', async () => {
  const cbCfg = { failureThreshold: 3, cooldownMs: 120 };
  let calls = 0;

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => upstreamAiClient.runWithResilience({
        channel: 'dify:cb-test',
        pool: 'realtime',
        breakerConfig: cbCfg,
        fn: async () => {
          calls += 1;
          throw upstreamAiClient.createHttpStatusError(429, 'rate limit exceeded', '测试通道');
        },
      }),
      (err) => err.statusCode === 429,
    );
  }
  assert.equal(calls, 3);

  const t0 = Date.now();
  await assert.rejects(
    () => upstreamAiClient.runWithResilience({
      channel: 'dify:cb-test',
      pool: 'realtime',
      breakerConfig: cbCfg,
      fn: async () => {
        calls += 1;
        return 'should-not-run';
      },
    }),
    (err) => err.statusCode === 503 && err.errorCode === 'AI_CIRCUIT_OPEN' && err.retryAfterSec >= 1,
  );
  assert.ok(Date.now() - t0 < 20, '熔断打开后必须快速失败');
  assert.equal(calls, 3, '熔断打开期间不得继续请求上游');

  await sleep(150);

  const recovered = await upstreamAiClient.runWithResilience({
    channel: 'dify:cb-test',
    pool: 'realtime',
    breakerConfig: cbCfg,
    fn: async () => {
      calls += 1;
      return 'healed';
    },
  });
  assert.equal(recovered, 'healed');
  assert.equal(calls, 4);

  const ch = upstreamAiClient.getHealthSnapshot().channels['dify:cb-test'];
  assert.equal(ch.state, 'CLOSED');
  assert.equal(ch.consecutiveFailures, 0);
  assert.equal(ch.totalShortCircuited, 1);
});

test('用例4: 401/403 配置故障绝不触发熔断', async () => {
  const cbCfg = { failureThreshold: 2, cooldownMs: 500 };
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(
      () => upstreamAiClient.runWithResilience({
        channel: 'llm:auth-test',
        pool: 'realtime',
        breakerConfig: cbCfg,
        fn: async () => {
          throw upstreamAiClient.createHttpStatusError(401, 'API key required for remote API access', 'LLM');
        },
      }),
      (err) => err.statusCode === 401,
    );
  }
  const ch = upstreamAiClient.getHealthSnapshot().channels['llm:auth-test'];
  assert.equal(ch.state, 'CLOSED');
  assert.equal(ch.consecutiveFailures, 0);
  assert.equal(ch.totalShortCircuited, 0);
});

test('用例5: 跨通道故障隔离 — 单通道熔断不影响其它通道', async () => {
  const cbCfg = { failureThreshold: 2, cooldownMs: 500 };
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(() => upstreamAiClient.runWithResilience({
      channel: 'dify:channel-a',
      breakerConfig: cbCfg,
      fn: async () => { throw upstreamAiClient.createHttpStatusError(503, 'service unavailable', 'A'); },
    }));
  }
  assert.equal(upstreamAiClient.getHealthSnapshot().channels['dify:channel-a'].state, 'OPEN');

  const okB = await upstreamAiClient.runWithResilience({
    channel: 'dify:channel-b',
    breakerConfig: cbCfg,
    fn: async () => 'channel-b-ok',
  });
  const okLlm = await upstreamAiClient.runWithResilience({
    channel: 'llm',
    breakerConfig: cbCfg,
    fn: async () => 'llm-ok',
  });
  assert.equal(okB, 'channel-b-ok');
  assert.equal(okLlm, 'llm-ok');
});

test('用例6: 一键回滚环境变量开关生效', async () => {
  process.env.ENABLE_AI_CIRCUIT_BREAKER = '0';
  process.env.ENABLE_AI_BULKHEAD = '0';

  const cbCfg = { failureThreshold: 2, cooldownMs: 500 };
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      () => upstreamAiClient.runWithResilience({
        channel: 'dify:switch-off',
        breakerConfig: cbCfg,
        fn: async () => { throw upstreamAiClient.createHttpStatusError(429, 'limit', 'switch'); },
      }),
      (err) => err.statusCode === 429,
    );
  }
  assert.equal(upstreamAiClient.getHealthSnapshot().channels['dify:switch-off'].state, 'CLOSED');

  const results = await Promise.all([1, 2, 3].map((n) => upstreamAiClient.runWithResilience({
    channel: `dify:bh-off-${n}`,
    bulkheadConfig: { maxConcurrency: 1, maxQueue: 0, queueTimeoutMs: 50 },
    fn: async () => { await sleep(30); return n; },
  })));
  assert.deepEqual(results, [1, 2, 3]);
});

test('用例7: 全部目标服务与路由均已接入 upstreamAiClient 契约校验', () => {
  const root = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

  assert.match(read('services/openaiCompatLlm.js'), /runWithResilience/);
  assert.match(read('services/insightSpeakProxy.js'), /dify:insight_speak/);
  assert.match(read('services/readMaterialCacheService.js'), /pool:\s*'background'/);
  assert.match(read('services/aestheticsPushService.js'), /pool:\s*'background'/);
  assert.match(read('services/gameTheoryCasePushService.js'), /pool:\s*'background'/);

  const server = read('server.js');
  assert.match(server, /app\.get\('\/api\/system\/ai-resilience'/);
  assert.match(server, /dify:write_review/);
  assert.match(server, /dify:grammar_polish/);
  assert.match(server, /dify:ascension/);
  assert.match(server, /dify:aesthetics_analyze/);
});
