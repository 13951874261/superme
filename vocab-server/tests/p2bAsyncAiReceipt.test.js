process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const asyncRunner = require('../services/asyncAiTaskRunner');
const taskQueue = require('../services/taskQueue');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test.beforeEach(() => {
  delete process.env.ENABLE_AI_ASYNC_RECEIPT;
});

test('shouldRunAsyncAiTask: 登录态默认异步，回滚开关/sync:true/无auth 走同步', () => {
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ auth: { userId: 'u1' }, body: {}, headers: {} }), true);
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ body: {}, headers: { 'x-prefer-async': '1' } }), true);
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ body: {}, query: { async: '1' }, headers: {} }), true);
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ body: { async: true }, headers: {} }), true);

  assert.equal(asyncRunner.shouldRunAsyncAiTask({ body: {}, headers: {} }), false);
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ auth: { userId: 'u1' }, body: { sync: true }, headers: {} }), false);
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ auth: { userId: 'u1' }, body: { async: false }, headers: {} }), false);

  process.env.ENABLE_AI_ASYNC_RECEIPT = '0';
  assert.equal(asyncRunner.shouldRunAsyncAiTask({ auth: { userId: 'u1' }, body: {}, headers: { 'x-prefer-async': '1' } }), false);
});

test('enqueueAiTask: <50ms 返回 202 入队回执、租户隔离、成功落库 result', async () => {
  const req = { auth: { userId: 'user-p2b-a' }, body: {} };
  const res = makeRes();

  const t0 = Date.now();
  asyncRunner.enqueueAiTask(req, res, {
    taskType: 'listen_analyze',
    taskName: '精听与弦外之音分析',
    runner: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { success: true, result: { comparison: { accuracy_score: '92%' } } };
    },
  });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 50, `enqueueAiTask 应立即返回，实际 ${elapsed}ms`);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.success, true);
  assert.equal(res.body.accepted, true);
  assert.equal(res.body.status, 'pending');
  assert.ok(res.body.taskId);

  // 租户隔离
  assert.ok(taskQueue.getPublicTask(res.body.taskId, 'user-p2b-a'));
  assert.equal(taskQueue.getPublicTask(res.body.taskId, 'user-p2b-b'), undefined);

  await new Promise((r) => setTimeout(r, 150));
  const finished = taskQueue.getPublicTask(res.body.taskId, 'user-p2b-a');
  assert.equal(finished.status, 'completed');
  assert.equal(finished.progress, 100);
  assert.deepEqual(finished.result, { success: true, result: { comparison: { accuracy_score: '92%' } } });
});

test('enqueueAiTask: 任务失败写入脱敏 error 与 errorCode/retryAfterSec', async () => {
  const req = { auth: { userId: 'user-p2b-err' }, body: {} };
  const res = makeRes();

  asyncRunner.enqueueAiTask(req, res, {
    taskType: 'game_theory_ascension',
    taskName: '高维因果升维研判',
    runner: async () => {
      const err = new Error('Traceback (most recent call last): PluginInvokeError rate limit 429');
      err.statusCode = 503;
      err.errorCode = 'AI_CIRCUIT_OPEN';
      err.retryAfterSec = 18;
      throw err;
    },
  });

  await new Promise((r) => setTimeout(r, 60));
  const failed = taskQueue.getPublicTask(res.body.taskId, 'user-p2b-err');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'AI_CIRCUIT_OPEN');
  assert.equal(failed.retryAfterSec, 18);
  assert.ok(!/Traceback|PluginInvokeError/.test(failed.error), '错误必须脱敏');
  assert.match(failed.error, /限流/);
});

test('server.js 契约: 7 条长耗时 AI 路由全部接入 enqueueAiTask 且 listen/analyze 先查缓存', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  for (const taskType of [
    'listen_analyze',
    'write_review',
    'grammar_polish',
    'game_theory_session_start',
    'game_theory_ascension',
    'read_penetration',
    'aesthetics_analyze',
  ]) {
    assert.match(server, new RegExp(`taskType:\\s*'${taskType}'`), `缺少异步任务类型 ${taskType}`);
  }
  const listenIdx = server.indexOf("app.post('/api/listen/analyze'");
  const cacheIdx = server.indexOf('getListenFromCache(', listenIdx);
  const enqueueIdx = server.indexOf("taskType: 'listen_analyze'", listenIdx);
  assert.ok(listenIdx > 0 && cacheIdx > listenIdx && enqueueIdx > cacheIdx, 'listen/analyze 必须先查缓存再入队');
});
