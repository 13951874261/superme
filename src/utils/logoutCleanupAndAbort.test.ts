import assert from 'node:assert/strict';
import test from 'node:test';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function installBrowserGlobals() {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const events: string[] = [];
  const win = {
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev: Event) {
      events.push(ev.type);
      return true;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  return { local, session, events };
}

test('P0-B: clearAccountStorageOnLogout 清空退出账号全部学习/习惯/会话键，保留整机偏好与他人桶', async () => {
  const { local, session } = installBrowserGlobals();
  const { clearAccountStorageOnLogout, learnKey, habitsStorageKey } = await import('./accountStorage.ts');

  local.setItem(learnKey('test1', 'user_current_profile'), 'test1 profile');
  local.setItem(learnKey('test1', 'english_theme'), '[TEST-QA] theme');
  local.setItem(learnKey('lnder', 'english_theme'), '商务谈判');
  local.setItem(habitsStorageKey('test1', '2026.12.30')!, '{"sleep":true}');
  local.setItem(habitsStorageKey('lnder', '2026.12.27')!, '{"sleep":false}');
  local.setItem('dify_embed_input_overrides', '{"foo":"bar"}');
  local.setItem('super_agent_user_id', 'test1');
  local.setItem('super_agent_bg_enabled', 'true');
  local.setItem('super_agent_default_voice', 'en-GB-LibbyNeural');
  local.setItem('super_agent_sound_volume', '0.5');
  session.setItem('dify_embed_iframe_url_v1', 'https://dify.example/v1');
  session.setItem('dify_embed_iframe_url_v2', 'https://dify.example/v2');

  clearAccountStorageOnLogout('test1');

  const remainingKeys: string[] = [];
  for (let i = 0; i < local.length; i += 1) remainingKeys.push(local.key(i)!);

  assert.equal(remainingKeys.filter((k) => k.startsWith('sa_learn:test1:')).length, 0);
  assert.equal(remainingKeys.filter((k) => k.startsWith('superme_habits_test1_')).length, 0);
  assert.equal(local.getItem('dify_embed_input_overrides'), null);
  assert.equal(local.getItem('super_agent_user_id'), null);
  assert.equal(session.getItem('dify_embed_iframe_url_v1'), null);
  assert.equal(session.getItem('dify_embed_iframe_url_v2'), null);

  // 整机偏好与另一账号分桶必须保留
  assert.equal(local.getItem('super_agent_bg_enabled'), 'true');
  assert.equal(local.getItem('super_agent_default_voice'), 'en-GB-LibbyNeural');
  assert.equal(local.getItem('super_agent_sound_volume'), '0.5');
  assert.equal(local.getItem(learnKey('lnder', 'english_theme')), '商务谈判');
  assert.equal(local.getItem(habitsStorageKey('lnder', '2026.12.27')!), '{"sleep":false}');
});

test('P0-B: 注销中止 dailyPack 2 秒轮询，中止后 0 次 /api/daily-pack/today 请求且 0 次 401', async () => {
  installBrowserGlobals();
  const { abortActiveSessionRequests, resetSessionLifecycle } = await import('../services/authAPI.ts');
  const { waitDailyPackUntilReady, isDailyPackAbortedError, invalidateDailyPackCache } = await import('../services/dailyPackAPI.ts');

  resetSessionLifecycle();
  invalidateDailyPackCache();

  let callCount = 0;
  let callsAfterAbort = 0;
  let aborted = false;
  (globalThis as any).fetch = async (url: string) => {
    if (String(url).includes('/api/daily-pack/today')) {
      callCount += 1;
      if (aborted) callsAfterAbort += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, status: 'generating', theme: 'QA' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const pollPromise = waitDailyPackUntilReady('flaw', { theme: 'QA' }, 'test1', 10_000);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(callCount, 1, '轮询应已发出首次查询');

  aborted = true;
  abortActiveSessionRequests();

  await assert.rejects(() => pollPromise, (err: unknown) => isDailyPackAbortedError(err));
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal(callsAfterAbort, 0, '注销中止后不得再发出任何 /api/daily-pack/today 请求');

  // 重新登录后应恢复可用
  resetSessionLifecycle();
  const okAfterReset = await import('../services/dailyPackAPI.ts').then((m) =>
    m.getTodayDailyPack({ theme: 'QA' }, 'lnder', { forceRefresh: true }),
  );
  assert.equal(okAfterReset.status, 'generating');
});

test('P0-B: /api/daily-pack/today 返回 401 时不重试并派发 AUTH_REQUIRED_EVENT', async () => {
  const { events } = installBrowserGlobals();
  const { AUTH_REQUIRED_EVENT, resetSessionLifecycle } = await import('../services/authAPI.ts');
  const { getTodayDailyPack, invalidateDailyPackCache } = await import('../services/dailyPackAPI.ts');

  resetSessionLifecycle();
  invalidateDailyPackCache();

  let calls = 0;
  (globalThis as any).fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 401,
      json: async () => ({ authenticated: false }),
    };
  };

  await assert.rejects(
    () => getTodayDailyPack({ theme: 'QA-401' }, 'test1', { forceRefresh: true }),
    (err: any) => err?.status === 401,
  );
  assert.equal(calls, 1, '401 必须立即停止不得重试');
  assert.ok(events.includes(AUTH_REQUIRED_EVENT), '必须广播 AUTH_REQUIRED_EVENT');
});
