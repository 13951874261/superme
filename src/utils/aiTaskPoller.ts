import { AUTH_REQUIRED_EVENT, getSessionSignal, isSessionAborted } from '../services/authAPI';

export const ASYNC_AI_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'X-Prefer-Async': '1',
};

export interface ResolveAsyncAiOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onAccepted?: (taskId: string) => void;
  fallbackError?: string;
}

function createAbortError(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

function createAuthError(): Error & { status?: number } {
  const err = new Error('登录状态已失效，请重新登录') as Error & { status?: number };
  err.status = 401;
  return err;
}

function getPollDelayMs(attempt: number): number {
  if (attempt < 5) return 600;
  if (attempt < 20) return 1000;
  return 1500;
}

function sleepWithSignals(ms: number, signal?: AbortSignal): Promise<boolean> {
  const sessionSignal = getSessionSignal();
  if (signal?.aborted || sessionSignal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      sessionSignal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      sessionSignal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    sessionSignal.addEventListener('abort', onAbort, { once: true });
  });
}

function createLinkedSignal(external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const sessionSignal = getSessionSignal();
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (external?.aborted || sessionSignal.aborted) {
    abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  external?.addEventListener('abort', abort, { once: true });
  sessionSignal.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      external?.removeEventListener('abort', abort);
      sessionSignal.removeEventListener('abort', abort);
    },
  };
}

/**
 * 透明解包同步 200 或异步 202 入队回执响应。
 * 若返回 `{ accepted: true, taskId }`，则在后台自适应轮询 `GET /api/tasks/:id` 直至终态；
 * 会话登出或外部 AbortSignal 触发时立即中止轮询。
 */
export async function resolveAsyncAiResponse<T = any>(
  response: Response,
  options: ResolveAsyncAiOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const fallbackError = options.fallbackError || '智能服务暂时不可用，请稍后重试';
  const data = await response.json().catch(() => null);

  if (response.status === 401) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
    }
    throw createAuthError();
  }

  if (!response.ok) {
    const msg = data?.error || data?.message || `${fallbackError} (HTTP ${response.status})`;
    throw new Error(String(msg));
  }

  if (data && data.accepted === true && typeof data.taskId === 'string' && data.taskId.trim()) {
    const taskId = data.taskId.trim();
    options.onAccepted?.(taskId);
    const startedAt = Date.now();
    let attempt = 0;

    while (Date.now() - startedAt < timeoutMs) {
      if (options.signal?.aborted || isSessionAborted()) {
        throw createAbortError();
      }

      const waitOk = await sleepWithSignals(getPollDelayMs(attempt), options.signal);
      attempt += 1;
      if (!waitOk) throw createAbortError();

      const { signal, cleanup } = createLinkedSignal(options.signal);
      let pollRes: Response;
      try {
        pollRes = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
          credentials: 'include',
          signal,
        });
      } catch (err) {
        if (options.signal?.aborted || isSessionAborted()) {
          throw createAbortError();
        }
        continue;
      } finally {
        cleanup();
      }

      if (pollRes.status === 401) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
        }
        throw createAuthError();
      }

      if (!pollRes.ok) {
        if (pollRes.status === 404) {
          throw new Error('任务不存在或已过期，请重新提交');
        }
        continue;
      }

      const body = await pollRes.json().catch(() => null);
      const task = body?.task ?? body;
      if (!task || typeof task !== 'object') continue;

      if (task.status === 'completed') {
        return task.result as T;
      }
      if (task.status === 'failed') {
        throw new Error(String(task.error || fallbackError));
      }
    }

    throw new Error('后台分析耗时过长，请稍后在任务中心查看结果');
  }

  return data as T;
}
