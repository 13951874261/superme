export interface LoginResponse {
  success: boolean;
  userId?: string;
  error?: string;
  errorCode?: string;
}

export const AUTH_REQUIRED_EVENT = 'auth-required';

type SessionResult = { authenticated: true; userId: string } | null;

declare global {
  interface Window {
    __INITIAL_SESSION_PROMISE__?: Promise<SessionResult> | null;
  }
}

const LOGIN_TIMEOUT_MS = 8000;

let sessionController = new AbortController();

export function getSessionSignal(): AbortSignal {
  return sessionController.signal;
}

export function isSessionAborted(): boolean {
  return sessionController.signal.aborted;
}

export function abortActiveSessionRequests(): void {
  if (!sessionController.signal.aborted) {
    sessionController.abort();
  }
}

export function resetSessionLifecycle(): AbortSignal {
  sessionController = new AbortController();
  return sessionController.signal;
}

export async function getSession(): Promise<SessionResult> {
  const res = await fetch('/api/auth/session', { credentials: 'include' });
  return res.ok ? res.json() : null;
}

export async function consumeInitialSession(): Promise<SessionResult> {
  if (typeof window !== 'undefined' && window.__INITIAL_SESSION_PROMISE__) {
    const pending = window.__INITIAL_SESSION_PROMISE__;
    window.__INITIAL_SESSION_PROMISE__ = null;
    try {
      return await pending;
    } catch {
      return null;
    }
  }
  return getSession();
}

export async function logout(): Promise<void> {
  const res = await fetch('/api/auth/logout', { method: 'POST' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error || '退出失败');
  }
}

export async function login(userId: string, inviteToken: string): Promise<LoginResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS);
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, inviteToken }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { success: false, error: data?.error || '登录失败', errorCode: data?.errorCode };
    return data as LoginResponse;
  } finally {
    clearTimeout(timer);
  }
}
