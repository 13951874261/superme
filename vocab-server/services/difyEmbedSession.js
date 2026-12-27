const EMBED_SESSION_BUDGET_MS = 2500;
const MIN_UPSTREAM_MS = 80;
const LEGACY_EMBED_SCOPES = ['@embed2', '@embed3'];

function loginAccountFromUserId(userId) {
  const raw = String(userId || '').trim();
  if (!raw) return '';
  const at = raw.indexOf('@');
  return at === -1 ? raw : raw.slice(0, at);
}

function candidateSessionIds(userId) {
  const loginId = loginAccountFromUserId(userId) || String(userId || '').trim();
  const ids = [loginId];
  for (const scope of LEGACY_EMBED_SCOPES) {
    ids.push(`${loginId}${scope}`);
  }
  return [...new Set(ids.filter(Boolean))];
}

const sessionLookups = new WeakMap();

async function resolveDifyEmbedSession(options = {}) {
  if (options.renew) return lookupDifyEmbedSession(options);
  const fetchImpl = options.fetchImpl || fetch;
  let pending = sessionLookups.get(fetchImpl);
  if (!pending) {
    pending = new Map();
    sessionLookups.set(fetchImpl, pending);
  }
  const key = JSON.stringify([
    options.userId, options.conversationId, options.webBaseUrl,
    options.appCode, options.budgetMs,
  ]);
  // 自定义时钟用于独立预算验证，不合并不同调用方的时钟。
  if (options.now) return lookupDifyEmbedSession(options);
  let promise = pending.get(key);
  if (!promise) {
    promise = lookupDifyEmbedSession(options).finally(() => {
      if (pending.get(key) === promise) pending.delete(key);
    });
    pending.set(key, promise);
  }
  return { ...await promise };
}

async function lookupDifyEmbedSession({
  userId,
  conversationId = '',
  renew = false,
  fetchImpl = fetch,
  webBaseUrl,
  appCode,
  now = Date.now,
  budgetMs = EMBED_SESSION_BUDGET_MS,
} = {}) {
  const loginId = loginAccountFromUserId(userId) || String(userId || '').trim();
  if (!loginId) {
    const err = new Error('缺少 userId 参数。');
    err.statusCode = 400;
    throw err;
  }

  if (renew) {
    return { conversationId: null, sessionUserId: loginId, stale: false, forceNew: true, reason: 'renew' };
  }

  const started = now();
  const remaining = () => Math.max(0, budgetMs - (now() - started));
  const root = String(webBaseUrl || '').replace(/\/$/, '').replace(/\/v1$/, '');
  const code = String(appCode || '').trim();
  if (!root || !code) {
    return { conversationId: null, sessionUserId: loginId, stale: false, forceNew: true, reason: 'misconfigured' };
  }

  let abortedByBudget = false;
  async function upstream(url, headers = {}) {
    if (remaining() < MIN_UPSTREAM_MS) {
      abortedByBudget = true;
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      abortedByBudget = true;
      controller.abort();
    }, remaining());
    try {
      return await fetchImpl(url, {
        headers: {
          'X-App-Code': code,
          ...headers,
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        abortedByBudget = true;
        console.warn('[embed-session] upstream aborted (budget exhausted):', url);
      } else {
        console.error('[embed-session] upstream failed:', err?.message || err);
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function passportFor(sessionUserId) {
    const url = `${root}/api/passport?user_id=${encodeURIComponent(sessionUserId)}`;
    const response = await upstream(url);
    if (!response || !response.ok) return '';
    const data = await response.json().catch(() => ({}));
    return String(data?.access_token || '').trim();
  }

  async function listConversations(token) {
    const url = `${root}/api/conversations?limit=10&sort_by=-updated_at`;
    const response = await upstream(url, { 'X-App-Passport': token });
    if (!response || !response.ok) return [];
    const data = await response.json().catch(() => ({}));
    return Array.isArray(data?.data) ? data.data : [];
  }

  async function messagesOk(token, convId) {
    if (!convId) return false;
    const url = `${root}/api/messages?conversation_id=${encodeURIComponent(convId)}&limit=1`;
    const response = await upstream(url, { 'X-App-Passport': token });
    return Boolean(response && response.ok);
  }

  const cached = String(conversationId || '').trim();

  async function lookupSlot(sessionUserId) {
    const token = await passportFor(sessionUserId);
    if (!token) return [];
    const conversations = await listConversations(token);
    return conversations
      .map((item) => ({
        conversationId: String(item?.id || '').trim(),
        sessionUserId,
        updatedAt: Number(item?.updated_at || 0),
        token,
      }))
      .filter((item) => item.conversationId);
  }

  const listed = (await Promise.all(candidateSessionIds(loginId).map(lookupSlot))).flat();
  listed.sort((a, b) => b.updatedAt - a.updatedAt);

  const candidates = [];
  for (const item of listed) {
    if (remaining() < MIN_UPSTREAM_MS) break;
    if (!(await messagesOk(item.token, item.conversationId))) continue;
    candidates.push(item);
    break;
  }

  if (cached) {
    const hit = candidates.find((item) => item.conversationId === cached);
    if (hit) {
      return { conversationId: hit.conversationId, sessionUserId: hit.sessionUserId, stale: false };
    }
  }

  if (!candidates.length) {
    return {
      conversationId: null,
      sessionUserId: loginId,
      stale: false,
      forceNew: true,
      reason: (abortedByBudget || remaining() < MIN_UPSTREAM_MS) ? 'timeout' : 'no_conversation',
    };
  }

  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  const best = candidates[0];
  return {
    conversationId: best.conversationId,
    sessionUserId: best.sessionUserId,
    stale: false,
    recovered: Boolean(cached && cached !== best.conversationId),
  };
}

module.exports = {
  EMBED_SESSION_BUDGET_MS,
  resolveDifyEmbedSession,
  candidateSessionIds,
};
