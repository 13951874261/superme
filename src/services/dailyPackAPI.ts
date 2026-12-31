import { getAppUserId, getInjectedUserCurrentProfile } from '../utils/profileHelper';
import { getAllWords, type VocabEntry } from './vocabAPI';
import { recordL1Response } from '../utils/perfSlaTelemetry';
import { AUTH_REQUIRED_EVENT, getSessionSignal, isSessionAborted } from './authAPI';

export interface WakeupWord {
  word: string;
  ipa: string;
  pronunciation_note: string;
  meaning_zh: string;
  example: string;
  slot?: 'theme' | 'theory';
}

export interface WakeupPayload {
  theme: string;
  _dedupeNotice?: string | null;
  vocab: WakeupWord[];
  grammar: {
    point: string;
    explanation: string;
    examples: Array<{ correct: string; incorrect: string }>;
  };
}

export interface FlawVocabWord extends WakeupWord {}

export interface DailyPackQueryInput {
  theme: string;
  historyExclude: string;
  userCurrentProfile: string;
}

export interface DailyPackResponse {
  success: boolean;
  status: 'missing' | 'ready' | 'failed' | 'generating';
  packDate?: string;
  theme?: string;
  currentTheme?: string;
  stale?: boolean;
  source?: string;
  errorMessage?: string | null;
  wakeup?: WakeupPayload | null;
  flawVocab?: FlawVocabWord[] | null;
  taskId?: string;
}

/** 禁止把 Node/浏览器网络原文展示给用户 */
export function friendlyDailyPackError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? '').trim();
  if (/唤醒服务暂时连不上|今日唤醒返回格式异常|今日唤醒缓存格式异常/.test(msg)) return msg;
  if (/fetch failed|Failed to fetch|NetworkError|Load failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    return '唤醒服务暂时连不上，请稍后点「立即生成」重试';
  }
  if (/Unexpected end of JSON input|LLM did not return JSON|Unexpected token.*JSON|SyntaxError/i.test(msg)) {
    return '今日唤醒返回格式异常，请稍后点「立即生成」重试';
  }
  return msg;
}

function createAbortedError(): Error {
  const err = new Error('请求已取消') as Error & { code?: string };
  err.name = 'AbortError';
  err.code = 'REQUEST_ABORTED';
  return err;
}

export function isDailyPackAbortedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'AbortError' || e.code === 'REQUEST_ABORTED';
}

function isAuthExpiredError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { status?: number }).status === 401);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  const sessionSignal = getSessionSignal();
  if (signal?.aborted || sessionSignal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = (typeof window !== 'undefined' ? window.setTimeout : setTimeout)(() => {
      cleanup();
      resolve(true);
    }, ms);
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      (typeof window !== 'undefined' ? window.clearTimeout : clearTimeout)(timer);
      signal?.removeEventListener('abort', onAbort);
      sessionSignal.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    sessionSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 缓存未命中后前台最多等 3 秒，超时转入任务中心 */
export const DAILY_PACK_RACE_MS = 3000;

export async function withDailyPackRace<T>(
  actionPromise: Promise<T>,
  timeoutMs: number = DAILY_PACK_RACE_MS,
): Promise<{ isTimeout: false; result: T } | { isTimeout: true }> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ isTimeout: true }>((resolve) => {
    timerId = setTimeout(() => resolve({ isTimeout: true }), timeoutMs);
  });
  try {
    return await Promise.race([
      actionPromise.then((result) => ({ isTimeout: false as const, result })),
      timeoutPromise,
    ]);
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

async function request<T>(path: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { timeoutMs = 30_000, signal: externalSignal, ...init } = options || {};
  const sessionSignal = getSessionSignal();
  if (externalSignal?.aborted || sessionSignal.aborted) {
    throw createAbortedError();
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  sessionSignal.addEventListener('abort', onExternalAbort, { once: true });
  const setTimer = typeof window !== 'undefined' ? window.setTimeout : setTimeout;
  const clearTimer = typeof window !== 'undefined' ? window.clearTimeout : clearTimeout;
  const timer = setTimer(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      ...init,
      signal: controller.signal,
    });
    if (res.status === 401) {
      invalidateDailyPackCache();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
      }
      const err = new Error('登录状态已失效，请重新登录') as Error & { status?: number };
      err.status = 401;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
    return data as T;
  } catch (err) {
    if (!timedOut && (externalSignal?.aborted || sessionSignal.aborted || isDailyPackAbortedError(err))) {
      throw createAbortedError();
    }
    if (isAuthExpiredError(err)) {
      throw err;
    }
    const name = err instanceof Error ? err.name : '';
    if (timedOut || name === 'AbortError' || controller.signal.aborted) {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`);
    }
    throw new Error(friendlyDailyPackError(err));
  } finally {
    clearTimer(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    sessionSignal.removeEventListener('abort', onExternalAbort);
  }
}

function normalizeDailyPackInput(input?: Partial<DailyPackQueryInput>): DailyPackQueryInput {
  return {
    theme: String(input?.theme || '').trim(),
    historyExclude: String(input?.historyExclude || '').trim(),
    userCurrentProfile: String(input?.userCurrentProfile || '').trim(),
  };
}

function buildTodayInflightKey(userId: string, input: DailyPackQueryInput) {
  return JSON.stringify({ userId, ...input });
}

export async function buildDailyPackQueryInput(theme: string): Promise<DailyPackQueryInput> {
  // 设置 500ms 极速超时，防止生词库网络波动/卡死导致首页唤醒包无法呈现
  // I6：userId 缺失的 400 不当成「词表为空」；超时/网络仍回退空 exclude（非隔离路径软降级）
  const wordsPromise = getAllWords({ limit: 50 }).catch((err: unknown) => {
    const msg = String((err as Error)?.message || err || '');
    if (/userId required|HTTP 400/i.test(msg)) {
      console.warn('[dailyPackAPI] vocab request rejected (not empty list):', msg);
    }
    return [] as VocabEntry[];
  });
  const timeoutPromise = new Promise<VocabEntry[]>((r) => setTimeout(() => r([]), 500));
  const words = await Promise.race([wordsPromise, timeoutPromise]);

  const historyExclude = words
    .slice()
    .sort((a, b) => Number(b?.added_at || 0) - Number(a?.added_at || 0))
    .map((item) => String(item?.word || '').trim())
    .filter(Boolean)
    .slice(0, 50)
    .join(', ');

  return {
    theme: String(theme || '').trim(),
    historyExclude,
    userCurrentProfile: getInjectedUserCurrentProfile({ theme: String(theme || '').trim() }),
  };
}

export async function fetchUserTheme(userId = getAppUserId()) {
  const data = await request<{ success: boolean; userId: string; theme: string }>(
    `/api/user/theme?userId=${encodeURIComponent(userId)}`,
    { timeoutMs: 20_000 },
  );
  return String(data?.theme || '').trim();
}

export async function syncUserTheme(theme: string, userId = getAppUserId()) {
  invalidateDailyPackCache();
  const res = await request<{ success: boolean; userId: string; theme: string }>('/api/user/theme', {
    method: 'PUT',
    body: JSON.stringify({ userId, theme }),
    timeoutMs: 20_000,
  });
  invalidateDailyPackCache();
  return res;
}

export async function fetchPregeneratedReadMaterial(
  theme: string,
  sceneType: string,
  sceneFramework: string,
  options?: { checkOnly?: boolean; signal?: AbortSignal },
) {
  return request<{
    success: boolean;
    status: string;
    body: string | null;
    taskId?: string;
    error?: string | null;
    accepted?: boolean;
  }>('/api/read/material-cache', {
    method: 'POST',
    body: JSON.stringify({
      theme,
      sceneType,
      sceneFramework,
      ...(options?.checkOnly ? { checkOnly: true } : {}),
    }),
    timeoutMs: 10_000,
    signal: options?.signal,
  });
}

/** 合并同一稳定输入快照的并发 today 请求，避免进站双模块各打一次占满连接 */
const todayInflight = new Map<string, Promise<DailyPackResponse>>();
const TODAY_CACHE_TTL_MS = 8_000;
const todayCache = new Map<string, { expiresAt: number; data: DailyPackResponse }>();

export function invalidateDailyPackCache() {
  todayCache.clear();
}

export async function getTodayDailyPack(
  input?: Partial<DailyPackQueryInput>,
  userId = getAppUserId(),
  options?: { forceRefresh?: boolean; signal?: AbortSignal },
) {
  if (options?.signal?.aborted || isSessionAborted()) {
    throw createAbortedError();
  }
  const uid = userId || 'default-user';
  const normalizedInput = normalizeDailyPackInput(input);
  const inflightKey = buildTodayInflightKey(uid, normalizedInput);
  if (options?.forceRefresh) {
    todayCache.delete(inflightKey);
  } else {
    const cached = todayCache.get(inflightKey);
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        return cached.data;
      }
      todayCache.delete(inflightKey);
    }
  }
  const existing = todayInflight.get(inflightKey);
  if (existing) return existing;

  const job = (async () => {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (options?.signal?.aborted || isSessionAborted()) {
        throw createAbortedError();
      }
      try {
        const result = await request<DailyPackResponse>('/api/daily-pack/today', {
          method: 'POST',
          body: JSON.stringify({
            userId: uid,
            theme: normalizedInput.theme,
            historyExclude: normalizedInput.historyExclude,
            userCurrentProfile: normalizedInput.userCurrentProfile,
          }),
          timeoutMs: 5_000,
          signal: options?.signal,
        });
        if (result.status === 'ready' || result.status === 'missing') {
          todayCache.set(inflightKey, {
            expiresAt: Date.now() + TODAY_CACHE_TTL_MS,
            data: result,
          });
        } else {
          todayCache.delete(inflightKey);
        }
        const durationMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
        recordL1Response('POST /api/daily-pack/today (Cache Read)', durationMs, true);
        return result;
      } catch (err) {
        if (isDailyPackAbortedError(err) || isAuthExpiredError(err)) {
          throw err;
        }
        lastErr = err;
        const msg = err instanceof Error ? err.message : '';
        if (!msg.includes('请求超时') || attempt === 2) break;
        const ok = await sleepWithAbort(200 * attempt, options?.signal);
        if (!ok) throw createAbortedError();
      }
    }
    const durationMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    recordL1Response('POST /api/daily-pack/today (Cache Read)', durationMs, false);
    throw lastErr instanceof Error ? lastErr : new Error('读取今日包失败');
  })();

  todayInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    todayInflight.delete(inflightKey);
  }
}

async function pollTodayUntilSettled(
  userId: string,
  input: DailyPackQueryInput,
  need: 'wakeup' | 'flaw' | 'both',
  timeoutMs = 180_000,
  signal?: AbortSignal,
): Promise<DailyPackResponse> {
  const started = Date.now();
  let last: DailyPackResponse | null = null;
  while (Date.now() - started < timeoutMs && !(signal?.aborted || isSessionAborted())) {
    try {
      last = await getTodayDailyPack(input, userId, { forceRefresh: true, signal });
    } catch (err) {
      if (isDailyPackAbortedError(err) || isAuthExpiredError(err)) throw err;
      // 后台轮询允许短暂网络抖动，鉴权等实际错误仍立即上报。
      if (!/请求超时|唤醒服务暂时连不上/.test(friendlyDailyPackError(err))) throw err;
      const ok = await sleepWithAbort(2000, signal);
      if (!ok) throw createAbortedError();
      continue;
    }
    if (last.status === 'failed') return last;
    if (last.status === 'ready') {
      if (need === 'wakeup' && last.wakeup) return last;
      if (need === 'flaw' && last.flawVocab?.length) return last;
      if (need === 'both' && last.wakeup && last.flawVocab?.length) return last;
      if (need === 'both' && last.wakeup) return last;
    }
    const ok = await sleepWithAbort(2000, signal);
    if (!ok) throw createAbortedError();
  }
  if (signal?.aborted || isSessionAborted()) throw createAbortedError();
  return last || { success: false, status: 'failed', errorMessage: '等待生成超时' };
}

export async function waitDailyPackUntilReady(
  type: 'wakeup' | 'flaw' | 'both',
  input?: Partial<DailyPackQueryInput>,
  userId = getAppUserId(),
  timeoutMs = 180_000,
  signal?: AbortSignal,
) {
  return pollTodayUntilSettled(
    userId,
    normalizeDailyPackInput(input),
    type === 'flaw' ? 'flaw' : type === 'wakeup' ? 'wakeup' : 'both',
    timeoutMs,
    signal,
  );
}

export async function regenerateDailyPack(
  type: 'wakeup' | 'flaw' | 'both' = 'both',
  input?: Partial<DailyPackQueryInput>,
  userId = getAppUserId(),
) {
  invalidateDailyPackCache();
  const normalizedInput = normalizeDailyPackInput(input);
  const res = await request<DailyPackResponse>('/api/daily-pack/regenerate', {
    method: 'POST',
    body: JSON.stringify({
      userId,
      type,
      theme: normalizedInput.theme,
      historyExclude: normalizedInput.historyExclude,
      userCurrentProfile: normalizedInput.userCurrentProfile,
    }),
    timeoutMs: 8_000,
  });
  invalidateDailyPackCache();
  return res;
}

function packSatisfiesNeed(pack: DailyPackResponse, need: 'wakeup' | 'flaw' | 'both') {
  if (pack.status === 'failed') return true;
  if (pack.status !== 'ready') return false;
  if (need === 'wakeup') return Boolean(pack.wakeup);
  if (need === 'flaw') return Boolean(pack.flawVocab?.length);
  return Boolean(pack.wakeup);
}

export async function raceDailyPackReady(
  first: DailyPackResponse,
  type: 'wakeup' | 'flaw' | 'both',
  input?: Partial<DailyPackQueryInput>,
  userId = getAppUserId(),
  signal?: AbortSignal,
): Promise<
  | { kind: 'ready'; pack: DailyPackResponse }
  | { kind: 'handoff'; pack: DailyPackResponse; wait: Promise<DailyPackResponse> }
> {
  const need = type === 'flaw' ? 'flaw' : type === 'wakeup' ? 'wakeup' : 'both';
  if (packSatisfiesNeed(first, need)) {
    return { kind: 'ready', pack: first };
  }
  const wait = waitDailyPackUntilReady(type, input, userId, 180_000, signal);
  const raced = await withDailyPackRace(wait);
  if ('result' in raced) {
    return { kind: 'ready', pack: raced.result };
  }
  return { kind: 'handoff', pack: first, wait };
}
