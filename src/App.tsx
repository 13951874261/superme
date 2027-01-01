import React, { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import LoginPage from './components/LoginPage';
import {
  AUTH_REQUIRED_EVENT,
  abortActiveSessionRequests,
  consumeInitialSession,
  logout,
  resetSessionLifecycle,
} from './services/authAPI';
import { invalidateDailyPackCache } from './services/dailyPackAPI';
import { clearAccountStorageOnLogout } from './utils/accountStorage';
import {
  getAppUserId,
  readStoredAppUserId,
  initializeAuthenticatedUserSession,
} from './utils/profileHelper';

// 定义八大核心模块的类型
export type ModuleType = 'listen' | 'speak' | 'read' | 'write' | 'english' | 'entertainment' | 'gametheory' | 'weekly';

const loadAuthenticatedApp = () => import('./components/AuthenticatedApp');
const AuthenticatedApp = lazy(loadAuthenticatedApp);

export default function App() {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);
  const [userId, setUserId] = useState(() => readStoredAppUserId());

  useEffect(() => {
    let cancelled = false;
    void consumeInitialSession().then(async (session) => {
      if (session) {
        resetSessionLifecycle();
        await initializeAuthenticatedUserSession(session.userId);
        if (cancelled) return;
        setUserId(session.userId);
      }
      if (cancelled) return;
      setIsAuthenticated(Boolean(session));
    }).catch(() => {
      if (cancelled) return;
      setIsAuthenticated(false);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (isAuthenticated !== false) return;
    let idleId: number | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const prefetch = () => {
      void loadAuthenticatedApp().catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(prefetch, { timeout: 2500 });
    } else {
      timeoutId = setTimeout(prefetch, 1500);
    }
    return () => {
      if (idleId !== undefined && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(idleId);
      }
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };
  }, [isAuthenticated]);

  useEffect(() => {
    const syncUserId = () => setUserId(getAppUserId());
    window.addEventListener('global-user-id-changed', syncUserId);
    return () => window.removeEventListener('global-user-id-changed', syncUserId);
  }, []);

  useEffect(() => {
    const requireLogin = () => setIsAuthenticated(false);
    window.addEventListener(AUTH_REQUIRED_EVENT, requireLogin);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, requireLogin);
  }, []);

  const handleLogout = useCallback(async () => {
    const currentUid = getAppUserId() || userId;
    abortActiveSessionRequests();
    invalidateDailyPackCache();
    try {
      await logout();
    } catch (err) {
      resetSessionLifecycle();
      throw err;
    }
    clearAccountStorageOnLogout(currentUid);
    setUserId('');
    setIsAuthenticated(false);
  }, [userId]);

  if (isAuthenticated === null) {
    return (
      <div className="w-screen h-screen bg-canvas flex items-center justify-center">
        <div className="text-xs font-medium tracking-widest text-zinc-400">正在验证会话…</div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginPage
        key="login-page"
        onUnlock={() => {
          resetSessionLifecycle();
          setUserId(getAppUserId());
          setIsAuthenticated(true);
        }}
      />
    );
  }

  return (
    <Suspense
      fallback={(
        <div className="w-screen h-screen bg-canvas flex items-center justify-center">
          <div className="text-xs font-medium tracking-widest text-zinc-400">正在加载工作台…</div>
        </div>
      )}
    >
      <AuthenticatedApp key={`app-shell-${userId}`} currentUserId={userId} onLogout={handleLogout} />
    </Suspense>
  );
}
