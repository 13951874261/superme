'use strict';

const DEFAULT_SERVER_BASE = 'https://app.liujingzhuwo.site';

function isAllowedServerBase(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.origin === DEFAULT_SERVER_BASE) return true;
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function getServerBase() {
  try {
    const stored = await chrome.storage.sync.get(['serverBase']);
    const candidate = stored && stored.serverBase ? String(stored.serverBase).replace(/\/$/, '') : '';
    if (candidate && isAllowedServerBase(candidate)) {
      return candidate;
    }
  } catch {
    // fallback to default
  }
  return DEFAULT_SERVER_BASE;
}

async function handleCheckSession() {
  const base = await getServerBase();
  try {
    const res = await fetch(`${base}/api/auth/session`, {
      method: 'GET',
      credentials: 'include',
    });
    if (res.status === 401) {
      return { ok: true, authenticated: false, serverBase: base };
    }
    if (!res.ok) {
      return { ok: false, error: `登录状态检查失败 (HTTP ${res.status})`, serverBase: base };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      authenticated: Boolean(data.authenticated),
      userId: data.userId || '',
      serverBase: base,
    };
  } catch {
    return { ok: false, error: '无法连接 Super-Agent 服务，请检查网络', serverBase: base };
  }
}

async function handleImportAndProcess(payload) {
  const base = await getServerBase();
  const body = {
    title: String((payload && payload.title) || '').trim().slice(0, 160) || '浏览器采集字幕',
    text: String((payload && payload.text) || '').trim(),
    sourceUrl: String((payload && payload.sourceUrl) || '').trim(),
    durationSec: Math.max(0, Math.round(Number(payload && payload.durationSec) || 0)),
    format: 'txt',
    sourceType: String((payload && payload.sourceType) || 'chrome_extension').trim() || 'chrome_extension',
    autoProcess: true,
  };
  try {
    const res = await fetch(`${base}/api/media/import-transcript`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      return { ok: false, code: 'AUTH_REQUIRED', error: '请先在 Chrome 登录 Super-Agent', serverBase: base };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return {
        ok: false,
        code: data.errorCode || 'IMPORT_FAILED',
        error: data.error || `提交失败 (HTTP ${res.status})`,
        serverBase: base,
      };
    }
    return {
      ok: true,
      asset: data.asset,
      taskId: data.taskId || '',
      status: data.status || '',
      mode: data.mode || 'transcript',
      serverBase: base,
    };
  } catch {
    return { ok: false, code: 'NETWORK_ERROR', error: '网络请求失败，请确认网络畅通后重试', serverBase: base };
  }
}

async function handleAcquireServerAudio(payload) {
  const base = await getServerBase();
  try {
    const res = await fetch(`${base}/api/media/acquire`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: String((payload && payload.url) || '').trim(),
        mode: 'audio',
        titleHint: String((payload && payload.titleHint) || '').trim().slice(0, 120),
      }),
    });
    if (res.status === 401) {
      return { ok: false, code: 'AUTH_REQUIRED', error: '请先在 Chrome 登录 Super-Agent', serverBase: base };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return {
        ok: false,
        code: data.errorCode || 'ACQUIRE_FAILED',
        error: data.error || `发送失败 (HTTP ${res.status})`,
        serverBase: base,
      };
    }
    return {
      ok: true,
      asset: data.asset,
      taskId: data.taskId || '',
      serverBase: base,
    };
  } catch {
    return { ok: false, code: 'NETWORK_ERROR', error: '网络请求失败，请确认网络畅通后重试', serverBase: base };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message && message.type;
  if (type === 'CHECK_SESSION') {
    handleCheckSession().then(sendResponse);
    return true;
  }
  if (type === 'IMPORT_AND_PROCESS') {
    handleImportAndProcess(message.payload).then(sendResponse);
    return true;
  }
  if (type === 'ACQUIRE_SERVER_AUDIO') {
    handleAcquireServerAudio(message.payload).then(sendResponse);
    return true;
  }
  return false;
});
