import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_GUARD_KEY,
  attemptChunkErrorReload,
  installChunkErrorRecovery,
  isDynamicImportChunkError,
} from './chunkRecovery.ts';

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

function createThrowingStorage(): Storage {
  const throwError = () => {
    throw new Error('storage disabled');
  };
  return {
    get length() {
      return 0;
    },
    clear: throwError,
    getItem: throwError,
    key: throwError,
    removeItem: throwError,
    setItem: throwError,
  };
}

function createFakeWindow() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      let defaultPrevented = false;
      const event = {
        type,
        preventDefault() {
          defaultPrevented = true;
        },
      } as unknown as Event;
      for (const listener of listeners.get(type) ?? []) {
        if (typeof listener === 'function') listener(event);
        else listener.handleEvent(event);
      }
      return { defaultPrevented };
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

test('isDynamicImportChunkError 准确识别各浏览器与 Vite 分包加载错误并排除普通错误', () => {
  const chunkErrors: unknown[] = [
    new TypeError('Failed to fetch dynamically imported module: https://app.liujingzhuwo.site/assets/learningUiAPI-B5zkeOvJ.js'),
    new TypeError('Importing a module script failed.'),
    new TypeError('error loading dynamically imported module'),
    new Error('Unable to preload CSS for /assets/index-abc.css'),
    Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' }),
    { payload: new Error('Failed to fetch dynamically imported module: /assets/foo.js') },
    'Loading CSS chunk 7 failed',
  ];
  for (const err of chunkErrors) {
    assert.equal(isDynamicImportChunkError(err), true, `应识别为分包错误: ${String(err)}`);
  }

  const nonChunkErrors: unknown[] = [
    new TypeError('Failed to fetch'),
    Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }),
    new Error('Authenticated userId missing'),
    null,
    undefined,
    '',
  ];
  for (const err of nonChunkErrors) {
    assert.equal(isDynamicImportChunkError(err), false, `不应识别为分包错误: ${String(err)}`);
  }
});

test('attemptChunkErrorReload 支持首次刷新、冷却窗口防死循环与存储异常安全兜底', () => {
  const storage = createMemoryStorage();
  let reloads = 0;
  const reload = () => {
    reloads += 1;
  };

  assert.equal(attemptChunkErrorReload({ storage, reload, now: 100_000 }), true);
  assert.equal(reloads, 1);
  assert.equal(storage.getItem(CHUNK_RELOAD_GUARD_KEY), '100000');

  assert.equal(
    attemptChunkErrorReload({ storage, reload, now: 100_000 + CHUNK_RELOAD_COOLDOWN_MS - 1 }),
    false,
  );
  assert.equal(reloads, 1);

  assert.equal(
    attemptChunkErrorReload({ storage, reload, now: 100_000 + CHUNK_RELOAD_COOLDOWN_MS }),
    true,
  );
  assert.equal(reloads, 2);
  assert.equal(storage.getItem(CHUNK_RELOAD_GUARD_KEY), String(100_000 + CHUNK_RELOAD_COOLDOWN_MS));

  assert.equal(attemptChunkErrorReload({ storage: null, reload, now: 200_000 }), false);
  assert.equal(attemptChunkErrorReload({ storage: createThrowingStorage(), reload, now: 200_000 }), false);
  assert.equal(reloads, 2);
});

test('installChunkErrorRecovery 监听 vite:preloadError、防重复刷新并支持解绑', () => {
  const fakeWindow = createFakeWindow();
  const storage = createMemoryStorage();
  let now = 50_000;
  let reloads = 0;

  const dispose = installChunkErrorRecovery(fakeWindow, {
    storage,
    reload: () => {
      reloads += 1;
    },
    now: () => now,
  });

  assert.equal(fakeWindow.listenerCount('vite:preloadError'), 1);

  const first = fakeWindow.dispatch('vite:preloadError');
  assert.equal(first.defaultPrevented, true);
  assert.equal(reloads, 1);

  now += 5_000;
  const second = fakeWindow.dispatch('vite:preloadError');
  assert.equal(second.defaultPrevented, false);
  assert.equal(reloads, 1);

  dispose();
  assert.equal(fakeWindow.listenerCount('vite:preloadError'), 0);

  now += CHUNK_RELOAD_COOLDOWN_MS;
  const afterDispose = fakeWindow.dispatch('vite:preloadError');
  assert.equal(afterDispose.defaultPrevented, false);
  assert.equal(reloads, 1);
});

test('源码契约：main.tsx 安装分包恢复监听且 LoginPage 分流登录成功后的初始化与分包错误', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const mainSource = fs.readFileSync(path.join(root, 'src', 'main.tsx'), 'utf8');
  const loginSource = fs.readFileSync(path.join(root, 'src', 'components', 'LoginPage.tsx'), 'utf8');

  assert.match(mainSource, /import\s*\{[^}]*installChunkErrorRecovery[^}]*\}\s*from\s*'\.\/utils\/chunkRecovery'/);
  assert.match(mainSource, /installChunkErrorRecovery\(window\)/);

  assert.match(loginSource, /import\s*\{[^}]*attemptChunkErrorReload[^}]*\}\s*from\s*'\.\.\/utils\/chunkRecovery'/);
  assert.match(loginSource, /import\s*\{[^}]*isDynamicImportChunkError[^}]*\}\s*from\s*'\.\.\/utils\/chunkRecovery'/);
  assert.match(loginSource, /let\s+loginSucceeded\s*=\s*false;/);
  assert.match(loginSource, /if\s*\(!result\.userId\)\s*throw\s+new\s+Error\('Authenticated userId missing'\);\s*loginSucceeded\s*=\s*true;/);
  assert.match(loginSource, /if\s*\(isDynamicImportChunkError\(err\)\)\s*\{\s*if\s*\(attemptChunkErrorReload\(\)\)\s*return;/);
  assert.match(loginSource, /系统已更新，请刷新页面后重试/);
  assert.match(loginSource, /登录已通过，但初始化会话失败，请刷新页面重试/);
  assert.match(loginSource, /暂时无法验证，请稍后重试/);
});
