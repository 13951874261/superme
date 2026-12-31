import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { abortActiveSessionRequests, resetSessionLifecycle } from '../services/authAPI';
import { resolveAsyncAiResponse } from './aiTaskPoller';

const origFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = origFetch;
  resetSessionLifecycle();
});

test('P2-B.1 同步 200 响应直接透传不轮询', async () => {
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const res = new Response(JSON.stringify({ success: true, result: { score: 9 } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await resolveAsyncAiResponse<{ success: boolean; result: { score: number } }>(res);
  assert.equal(data.success, true);
  assert.equal(data.result.score, 9);
  assert.equal(fetchCalls, 0);
});

test('P2-B.2 202 异步回执轮询直至 completed 并返回 task.result', async () => {
  resetSessionLifecycle();
  let polls = 0;
  const acceptedIds: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    polls += 1;
    assert.match(String(url), /\/api\/tasks\/task_listen_123/);
    if (polls === 1) {
      return new Response(JSON.stringify({ success: true, task: { id: 'task_listen_123', status: 'running', progress: 40 } }), { status: 200 });
    }
    return new Response(JSON.stringify({
      success: true,
      task: { id: 'task_listen_123', status: 'completed', progress: 100, result: { success: true, result: { accuracy: '95%' } } },
    }), { status: 200 });
  }) as typeof fetch;

  const res = new Response(JSON.stringify({ success: true, accepted: true, status: 'pending', taskId: 'task_listen_123' }), {
    status: 202,
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await resolveAsyncAiResponse<any>(res, {
    onAccepted: (id) => acceptedIds.push(id),
  });
  assert.deepEqual(acceptedIds, ['task_listen_123']);
  assert.equal(polls, 2);
  assert.equal(data.result.accuracy, '95%');
});

test('P2-B.3 202 异步任务失败时抛出脱敏错误信息', async () => {
  resetSessionLifecycle();
  globalThis.fetch = (async () => new Response(JSON.stringify({
    success: true,
    task: { id: 'task_fail_1', status: 'failed', error: '上游智能通道触发限流保护，请约 20 秒后重试' },
  }), { status: 200 })) as typeof fetch;

  const res = new Response(JSON.stringify({ success: true, accepted: true, taskId: 'task_fail_1' }), { status: 202 });
  await assert.rejects(
    () => resolveAsyncAiResponse(res),
    /触发限流保护/,
  );
});

test('P2-B.4 登出 abortActiveSessionRequests 立即中止轮询', async () => {
  resetSessionLifecycle();
  let polls = 0;
  globalThis.fetch = (async () => {
    polls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const res = new Response(JSON.stringify({ success: true, accepted: true, taskId: 'task_abort_1' }), { status: 202 });
  setTimeout(() => abortActiveSessionRequests(), 50);

  await assert.rejects(
    () => resolveAsyncAiResponse(res),
    (err: Error) => err.name === 'AbortError',
  );
  assert.equal(polls, 0, '登出取消后不得继续发出轮询请求');
});

test('P2-B.5 7 处前端调用方与 WriteTab 防连点/进度条契约', () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  assert.match(read('src/services/listeningAPI.ts'), /resolveAsyncAiResponse/);
  assert.match(read('src/services/difyAPI.ts'), /resolveAsyncAiResponse/);
  assert.match(read('src/components/modules/EntertainmentModule.tsx'), /resolveAsyncAiResponse/);
  assert.match(read('src/components/modules/GrammarPolishTrainer.tsx'), /resolveAsyncAiResponse/);

  const writeTab = read('src/components/modules/english/tabs/WriteTab.tsx');
  assert.match(writeTab, /challengeLockRef/);
  assert.match(writeTab, /AI 正在生成高管写作挑战任务/);
});
