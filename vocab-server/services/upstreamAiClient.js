const { sanitizeUpstreamErrorMessage } = require('./difyResponseGuard');

const DEFAULT_POOL_CONFIG = {
  realtime: {
    maxConcurrency: 6,
    maxQueue: 24,
    queueTimeoutMs: 8000,
  },
  background: {
    maxConcurrency: 2,
    maxQueue: 40,
    queueTimeoutMs: 15000,
  },
};

const pools = {
  realtime: { active: 0, queue: [], rejected: 0, timedOut: 0, completed: 0 },
  background: { active: 0, queue: [], rejected: 0, timedOut: 0, completed: 0 },
};

const channels = new Map();

function readPositiveInt(envName, fallback) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function isBulkheadEnabled() {
  return process.env.ENABLE_AI_BULKHEAD !== '0';
}

function isCircuitBreakerEnabled() {
  return process.env.ENABLE_AI_CIRCUIT_BREAKER !== '0';
}

function resolvePoolConfig(poolName, overrides) {
  const key = poolName === 'background' ? 'background' : 'realtime';
  const def = DEFAULT_POOL_CONFIG[key];
  const prefix = key === 'background' ? 'AI_BULKHEAD_BACKGROUND' : 'AI_BULKHEAD_REALTIME';
  return {
    maxConcurrency: overrides?.maxConcurrency ?? Math.max(1, readPositiveInt(`${prefix}_MAX`, def.maxConcurrency)),
    maxQueue: overrides?.maxQueue ?? readPositiveInt(`${prefix}_QUEUE`, def.maxQueue),
    queueTimeoutMs: overrides?.queueTimeoutMs ?? readPositiveInt(`${prefix}_QUEUE_TIMEOUT_MS`, def.queueTimeoutMs),
  };
}

function resolveBreakerConfig(overrides) {
  return {
    failureThreshold: overrides?.failureThreshold ?? Math.max(1, readPositiveInt('AI_CB_FAILURE_THRESHOLD', 3)),
    cooldownMs: overrides?.cooldownMs ?? Math.max(0, readPositiveInt('AI_CB_COOLDOWN_MS', 20000)),
  };
}

function getChannelState(channel) {
  const key = String(channel || 'default').trim() || 'default';
  let st = channels.get(key);
  if (!st) {
    st = {
      name: key,
      state: 'CLOSED', // CLOSED | OPEN | HALF_OPEN
      consecutiveFailures: 0,
      openUntil: 0,
      halfOpenInFlight: false,
      totalCalls: 0,
      totalFailures: 0,
      totalShortCircuited: 0,
      lastFailureAt: 0,
      lastErrorCode: '',
    };
    channels.set(key, st);
  }
  return st;
}

function extractStatusCode(err) {
  const code = Number(err?.statusCode ?? err?.status ?? 0);
  return Number.isFinite(code) && code > 0 ? code : 0;
}

function isAuthOrConfigError(err) {
  if (!err) return false;
  const status = extractStatusCode(err);
  if (status === 400 || status === 401 || status === 403 || status === 404) return true;
  const errorCode = String(err.errorCode || '');
  if (
    errorCode === 'LLM_CONFIG_INVALID'
    || errorCode === 'LLM_UPSTREAM_UNAUTHORIZED'
    || errorCode === 'UPSTREAM_AUTH_ERROR'
    || errorCode === 'DIFY_KEY_MISSING'
  ) {
    return true;
  }
  return false;
}

function isTransientOverloadError(err) {
  if (!err || isAuthOrConfigError(err)) return false;
  const status = extractStatusCode(err);
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  const name = String(err.name || '');
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const sysCode = String(err.code || err.cause?.code || '');
  if (
    sysCode === 'ETIMEDOUT'
    || sysCode === 'ECONNRESET'
    || sysCode === 'UND_ERR_CONNECT_TIMEOUT'
    || sysCode === 'UND_ERR_HEADERS_TIMEOUT'
    || sysCode === 'UND_ERR_SOCKET'
  ) {
    return true;
  }
  const msg = String(err.message || '');
  return /\b(429|502|503|504)\b|rate limit|usage limit|too many requests|LLM timeout/i.test(msg);
}

function createHttpStatusError(status, rawBody, label = '智能服务') {
  const numericStatus = Number(status) || 502;
  let errorCode = 'UPSTREAM_ERROR';
  let fallback = `${label}暂时不可用，请稍后重试`;
  if (numericStatus === 401 || numericStatus === 403) {
    errorCode = 'UPSTREAM_AUTH_ERROR';
    fallback = '上游模型鉴权异常，请联系管理员检查服务配置';
  } else if (numericStatus === 429) {
    errorCode = 'UPSTREAM_RATE_LIMITED';
    fallback = `${label}当前触发额度限流，请稍后重试`;
  } else if (numericStatus >= 500) {
    errorCode = 'UPSTREAM_OVERLOAD';
    fallback = `${label}暂时繁忙，请稍后重试`;
  }
  const safeMsg = sanitizeUpstreamErrorMessage(rawBody, fallback);
  const err = new Error(safeMsg);
  err.statusCode = numericStatus;
  err.errorCode = errorCode;
  return err;
}

function acquireSlot(poolName, overrides) {
  if (!isBulkheadEnabled()) {
    return Promise.resolve(() => {});
  }
  const key = poolName === 'background' ? 'background' : 'realtime';
  const pool = pools[key];
  const cfg = resolvePoolConfig(key, overrides);

  const release = () => {
    pool.active = Math.max(0, pool.active - 1);
    pool.completed += 1;
    while (pool.queue.length > 0 && pool.active < cfg.maxConcurrency) {
      const waiter = pool.queue.shift();
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      pool.active += 1;
      waiter.resolve(release);
      break;
    }
  };

  if (pool.active < cfg.maxConcurrency) {
    pool.active += 1;
    return Promise.resolve(release);
  }

  if (pool.queue.length >= cfg.maxQueue) {
    pool.rejected += 1;
    const err = new Error('当前智能请求并发较高，请稍后重试');
    err.statusCode = 503;
    err.errorCode = 'AI_BULKHEAD_REJECTED';
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const waiter = { settled: false, timer: null, resolve, reject };
    if (cfg.queueTimeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = pool.queue.indexOf(waiter);
        if (idx >= 0) pool.queue.splice(idx, 1);
        pool.timedOut += 1;
        const err = new Error('智能请求排队超时，请稍后重试');
        err.statusCode = 503;
        err.errorCode = 'AI_BULKHEAD_TIMEOUT';
        reject(err);
      }, cfg.queueTimeoutMs);
      waiter.timer.unref?.();
    }
    pool.queue.push(waiter);
  });
}

function buildCircuitOpenError(st, now) {
  const remainingMs = Math.max(1000, st.openUntil - now);
  const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const err = new Error(`上游智能通道触发限流保护，请约 ${retryAfterSec} 秒后重试`);
  err.statusCode = 503;
  err.errorCode = 'AI_CIRCUIT_OPEN';
  err.retryAfterSec = retryAfterSec;
  return err;
}

async function runWithResilience({
  channel = 'default',
  pool = 'realtime',
  fn,
  label = '智能服务',
  bulkheadConfig,
  breakerConfig,
} = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('runWithResilience requires fn');
  }

  const st = getChannelState(channel);
  const cbEnabled = isCircuitBreakerEnabled();
  const cbCfg = resolveBreakerConfig(breakerConfig);
  const now = Date.now();
  let isProbe = false;

  st.totalCalls += 1;

  if (cbEnabled) {
    if (st.state === 'OPEN') {
      if (now < st.openUntil) {
        st.totalShortCircuited += 1;
        throw buildCircuitOpenError(st, now);
      }
      st.state = 'HALF_OPEN';
      st.halfOpenInFlight = false;
    }
    if (st.state === 'HALF_OPEN') {
      if (st.halfOpenInFlight) {
        st.totalShortCircuited += 1;
        throw buildCircuitOpenError(st, now);
      }
      st.halfOpenInFlight = true;
      isProbe = true;
    }
  }

  let release = null;
  try {
    release = await acquireSlot(pool, bulkheadConfig);
    const result = await fn();
    if (cbEnabled) {
      if (st.state === 'HALF_OPEN' || st.consecutiveFailures > 0) {
        st.state = 'CLOSED';
        st.consecutiveFailures = 0;
        st.openUntil = 0;
      }
    }
    return result;
  } catch (err) {
    const code = String(err?.errorCode || '');
    const isBulkheadErr = code === 'AI_BULKHEAD_REJECTED' || code === 'AI_BULKHEAD_TIMEOUT';

    if (isAuthOrConfigError(err)) {
      console.error(`[AI Auth/Config Alert] channel=${st.name} label=${label} status=${extractStatusCode(err)} code=${code || 'AUTH_OR_CONFIG'}`);
      // 401/403 配置故障绝不触发熔断
      if (isProbe) {
        st.state = 'CLOSED';
        st.consecutiveFailures = 0;
        st.openUntil = 0;
      }
      throw err;
    }

    if (!isBulkheadErr && cbEnabled && isTransientOverloadError(err)) {
      st.totalFailures += 1;
      st.lastFailureAt = Date.now();
      st.lastErrorCode = code || String(extractStatusCode(err) || err.name || 'TRANSIENT');
      if (isProbe) {
        st.state = 'OPEN';
        st.openUntil = Date.now() + cbCfg.cooldownMs;
        st.consecutiveFailures = Math.max(st.consecutiveFailures + 1, cbCfg.failureThreshold);
      } else {
        st.consecutiveFailures += 1;
        if (st.consecutiveFailures >= cbCfg.failureThreshold && cbCfg.cooldownMs > 0) {
          st.state = 'OPEN';
          st.openUntil = Date.now() + cbCfg.cooldownMs;
          console.warn(`[AI Circuit] opened channel=${st.name} failures=${st.consecutiveFailures} cooldownMs=${cbCfg.cooldownMs}`);
        }
      }
    } else if (isProbe) {
      // 非瞬态错误不重新熔断，仅释放半开状态
      st.state = 'CLOSED';
      st.consecutiveFailures = 0;
      st.openUntil = 0;
    }

    throw err;
  } finally {
    if (isProbe) {
      st.halfOpenInFlight = false;
    }
    if (release) {
      release();
    }
  }
}

function getHealthSnapshot() {
  const poolSnap = {};
  for (const [name, p] of Object.entries(pools)) {
    poolSnap[name] = {
      active: p.active,
      queued: p.queue.length,
      rejected: p.rejected,
      timedOut: p.timedOut,
      completed: p.completed,
    };
  }
  const channelSnap = {};
  for (const [name, st] of channels.entries()) {
    channelSnap[name] = {
      state: st.state,
      consecutiveFailures: st.consecutiveFailures,
      openUntil: st.openUntil,
      totalCalls: st.totalCalls,
      totalFailures: st.totalFailures,
      totalShortCircuited: st.totalShortCircuited,
      lastFailureAt: st.lastFailureAt,
      lastErrorCode: st.lastErrorCode,
    };
  }
  return {
    bulkheadEnabled: isBulkheadEnabled(),
    circuitBreakerEnabled: isCircuitBreakerEnabled(),
    pools: poolSnap,
    channels: channelSnap,
  };
}

function resetAll() {
  for (const p of Object.values(pools)) {
    p.active = 0;
    while (p.queue.length > 0) {
      const waiter = p.queue.shift();
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.settled = true;
    }
    p.rejected = 0;
    p.timedOut = 0;
    p.completed = 0;
  }
  channels.clear();
}

module.exports = {
  runWithResilience,
  isAuthOrConfigError,
  isTransientOverloadError,
  createHttpStatusError,
  getHealthSnapshot,
  resetAll,
};
