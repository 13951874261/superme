const assert = require('assert');

// NODE_ENV=test 必须在 require 前设置，使队列使用独立临时目录并关闭定时清理。
process.env.NODE_ENV = 'test';

const taskQueue = require('../services/taskQueue');

function wipeAll() {
  for (const t of taskQueue.getAllTasks()) taskQueue.tasks.delete(t.id);
  taskQueue._save();
}

function finish(id) {
  taskQueue.updateTask(id, { status: 'completed', progress: 100 });
}

// 模拟请求中间件：在租户上下文内创建任务，且不显式传 userId（与 server.js 的 23 处调用一致）。
function createAs(userId, type, name) {
  return taskQueue.runWithTenant(userId, () => taskQueue.createTask(type, name));
}

function testRequestCreatedTasksAreTaggedAndIsolated() {
  wipeAll();
  const types = ['vocab_add', 'daily_pack', 'material', 'game_theory', 'insight_case_backfill', 'video', 'speak', 'vault_export'];
  const aIds = types.map((t) => createAs('userA', t, `A-${t}`).id);
  const bTask = createAs('userB', 'daily_pack', 'B-only');

  const aList = taskQueue.getPublicTasks('userA').map((t) => t.id).sort();
  const bList = taskQueue.getPublicTasks('userB').map((t) => t.id);
  assert.deepStrictEqual(aList, [...aIds].sort());
  assert.deepStrictEqual(bList, [bTask.id]);
  assert.strictEqual(aList.filter((id) => bList.includes(id)).length, 0, '账号间可见任务重叠必须为 0');
}

function testCrossTenantAccessIs404() {
  wipeAll();
  const a = createAs('userA', 'daily_pack', 'A');
  finish(a.id);
  assert.strictEqual(taskQueue.getPublicTask(a.id, 'userB'), undefined);
  assert.strictEqual(taskQueue.deletePublicTask(a.id, 'userB').code, 404);
  assert.ok(taskQueue.getTask(a.id), 'B 的删除请求不得删掉 A 的任务');
  assert.strictEqual(taskQueue.getPublicTask(a.id, 'userA').id, a.id);
}

function testClearFinishedOnlyAffectsOwnTasks() {
  wipeAll();
  const a = createAs('userA', 'url', 'A');
  const b = createAs('userB', 'url', 'B');
  finish(a.id);
  finish(b.id);
  const r = taskQueue.clearFinishedTasks('userB');
  assert.strictEqual(r.deleted, 1);
  assert.ok(taskQueue.getTask(a.id), 'A 的终态任务不得被 B 清空');
  assert.strictEqual(taskQueue.getTask(b.id), undefined);
  assert.strictEqual(taskQueue.clearFinishedTasks().deleted, 0, '无 userId 不得清空任何任务');
}

function testUntaggedAndSystemTasksAreHidden() {
  wipeAll();
  // 无租户上下文（如定时任务）与历史无归属任务：对任何账号都不可见。
  const legacy = taskQueue.createTask('daily_pack', 'legacy-no-owner');
  const system = taskQueue.runWithTenant('userA', () => taskQueue.createTask('insight_daily_cron', 'sys', { system: true }));
  assert.strictEqual(legacy.userId, undefined);
  assert.strictEqual(system.userId, undefined);
  assert.deepStrictEqual(taskQueue.getPublicTasks('userA'), []);
  assert.deepStrictEqual(taskQueue.getPublicTasks(), []);
  assert.strictEqual(taskQueue.getPublicTask(legacy.id, 'userA'), undefined);
}

function testExplicitUserIdWinsAndSurvivesAsyncBoundary() {
  wipeAll();
  const explicit = taskQueue.runWithTenant('userA', () => taskQueue.createTask('tts', 'x', { userId: 'userC' }));
  assert.strictEqual(explicit.userId, 'userC');
  return taskQueue.runWithTenant('userA', async () => {
    await new Promise((r) => setTimeout(r, 5));
    const later = taskQueue.createTask('material', 'after-await');
    assert.strictEqual(later.userId, 'userA', '异步边界后仍应归属当前租户');
  });
}

(async () => {
  try {
    testRequestCreatedTasksAreTaggedAndIsolated();
    testCrossTenantAccessIs404();
    testClearFinishedOnlyAffectsOwnTasks();
    testUntaggedAndSystemTasksAreHidden();
    await testExplicitUserIdWinsAndSurvivesAsyncBoundary();
    wipeAll();
    console.log('✅ tasksTenantIsolation.test.js 通过');
  } catch (e) {
    console.error('❌', e);
    process.exit(1);
  }
})();
