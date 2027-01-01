import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import TextHighlighter from './TextHighlighter';
import { getTodayDateDot } from '../utils/date';
import { EnglishProvider, useEnglishContext, useThemeMastery } from './modules/english/context/EnglishContext';
import { TaskProvider } from './TaskContext';
import { playError } from '../utils/soundEffects';
import BackgroundOverlay from './BackgroundOverlay';
import { HelpCircle, X } from 'lucide-react';
import { ToastProvider } from './Toast';
import { NearHandoffHost } from './NearHandoffNotice';
import { AnchoredOverlayHost } from './overlays/AnchoredOverlayHost';
import { useBiweeklyReviewTrigger } from '../hooks/useBiweeklyReviewTrigger';
import type { ModuleType } from '../App';
import {
  loadDifyChatbotEmbed,
  refreshDifyChatbotContext,
  rotateEmbedSessionOnPageLoad,
  rotateEmbedSessionOnRouteChange,
} from '../utils/difyChatbot';
import {
  isProfileStale,
  loadUserProfileFromServer,
} from '../utils/profileHelper';

const Sidebar = lazy(() => import('./Sidebar'));
const MainContent = lazy(() => import('./MainContent'));
const RightPanel = lazy(() => import('./RightPanel'));
const GlobalTaskCenter = lazy(() => import('./GlobalTaskCenter'));
const CyberneticLockModal = lazy(() => import('./CyberneticLockModal'));
const GlobalSettingsPanel = lazy(() => import('./GlobalSettingsPanel'));
const BiweeklyReviewModal = lazy(() => import('./modules/BiweeklyReviewModal'));

interface AppContentProps {
  currentUserId: string;
  onLogout: () => Promise<void>;
}

function AppContent({ currentUserId, onLogout }: AppContentProps) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => window.matchMedia('(min-width: 768px)').matches);
  const [isFocusMode, setIsFocusMode] = useState(false);
  const sidebarBeforeFocusRef = useRef(isSidebarOpen);
  const [isChatOpen, setIsChatOpen] = useState(false);

  const toggleSidebar = useCallback(() => {
    setIsSidebarOpen(prev => !prev);
  }, []);

  const toggleFocusMode = useCallback(() => {
    setIsFocusMode((prev) => {
      if (!prev) {
        sidebarBeforeFocusRef.current = isSidebarOpen;
        setIsSidebarOpen(false);
        setIsRightPanelOpen(false);
        try {
          void document.documentElement.requestFullscreen?.().catch(() => {});
        } catch {
          // 忽略浏览器/无头环境的全屏限制
        }
        return true;
      }
      setIsSidebarOpen(sidebarBeforeFocusRef.current);
      try {
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {});
        }
      } catch {
        // 忽略退出全屏异常
      }
      return false;
    });
  }, [isSidebarOpen]);

  useEffect(() => {
    if (!isFocusMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFocusMode(false);
        setIsSidebarOpen(sidebarBeforeFocusRef.current);
        try {
          if (document.fullscreenElement) {
            void document.exitFullscreen?.().catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocusMode]);

  const chatbotOpenTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearChatbotOpenTimer = useCallback(() => {
    if (chatbotOpenTimerRef.current !== null) {
      clearInterval(chatbotOpenTimerRef.current);
      chatbotOpenTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearChatbotOpenTimer(), [clearChatbotOpenTimer]);

  const toggleChatbot = useCallback(() => {
    setIsChatOpen(prev => {
      const nextState = !prev;
      clearChatbotOpenTimer();

      const openDifyWidget = (): boolean => {
        const dify = window.difyChatbot;
        if (dify && typeof dify.open === 'function') {
          dify.open();
          return true;
        }
        const bubbleBtn = document.getElementById('dify-chatbot-bubble-button');
        if (bubbleBtn) {
          bubbleBtn.click();
          return true;
        }
        return false;
      };

      if (!prev) {
        loadDifyChatbotEmbed();
        void loadUserProfileFromServer().then(() => refreshDifyChatbotContext());
        if (!openDifyWidget()) {
          // 首次按需加载脚本后短时轮询就绪即自动展开，避免用户点两下
          let attempts = 0;
          chatbotOpenTimerRef.current = setInterval(() => {
            attempts += 1;
            if (openDifyWidget() || attempts >= 20) {
              clearChatbotOpenTimer();
            }
          }, 150);
        }
      } else {
        const dify = window.difyChatbot;
        if (dify && typeof dify.close === 'function') {
          dify.close();
        } else {
          document.getElementById('dify-chatbot-bubble-button')?.click();
        }
      }
      return nextState;
    });
  }, [clearChatbotOpenTimer]);

  const [selectedDate, setSelectedDate] = useState(getTodayDateDot());
  const [activeModule, setActiveModule] = useState<ModuleType>('english');
  const [isRightPanelOpen, setIsRightPanelOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<'assistant' | 'context'>('assistant');
  const [highlightedWordData, setHighlightedWordData] = useState<any>(null);

  const { setActiveTab } = useEnglishContext();
  const { theme, masteryData, pendingSentenceDebt } = useThemeMastery();
  const [isLockModalOpen, setIsLockModalOpen] = useState(false);
  const { shouldForceModal } = useBiweeklyReviewTrigger();
  const [isReviewOpen, setIsReviewOpen] = useState(false);

  const [bgEnabled, setBgEnabled] = useState(
    localStorage.getItem('super_agent_bg_enabled') !== 'false'
  );

  useEffect(() => {
    rotateEmbedSessionOnPageLoad();

    const onVisible = () => {
      if (document.visibilityState === 'visible' && isProfileStale()) {
        void loadUserProfileFromServer();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => {
    const openReview = () => setIsReviewOpen(true);
    window.addEventListener('open-biweekly-review', openReview);
    return () => window.removeEventListener('open-biweekly-review', openReview);
  }, []);

  useEffect(() => {
    const refreshChatbot = () => refreshDifyChatbotContext();
    window.addEventListener('dify-context-refresh-needed', refreshChatbot);
    return () => window.removeEventListener('dify-context-refresh-needed', refreshChatbot);
  }, []);

  useEffect(() => {
    const handleProfileChange = () => {
      refreshDifyChatbotContext();
    };
    window.addEventListener('global-profile-changed', handleProfileChange);
    return () => window.removeEventListener('global-profile-changed', handleProfileChange);
  }, []);

  useEffect(() => {
    const handleSettingsChange = () => {
      setBgEnabled(localStorage.getItem('super_agent_bg_enabled') !== 'false');
    };
    window.addEventListener('global-settings-changed', handleSettingsChange);
    return () => window.removeEventListener('global-settings-changed', handleSettingsChange);
  }, []);

  const handleLockTrigger = useCallback(() => {
    playError();
    if (shouldForceModal) {
      setIsReviewOpen(true);
      return;
    }
    setIsLockModalOpen(true);
  }, [shouldForceModal]);

  const [isInterceptorEnabled, setIsInterceptorEnabled] = useState(
    localStorage.getItem('super_agent_global_interceptor') !== 'false'
  );

  useEffect(() => {
    const handleSettingsChange = () => {
      setIsInterceptorEnabled(localStorage.getItem('super_agent_global_interceptor') !== 'false');
    };
    window.addEventListener('global-settings-changed', handleSettingsChange);
    return () => window.removeEventListener('global-settings-changed', handleSettingsChange);
  }, []);

  const isLocked = isInterceptorEnabled && (!!pendingSentenceDebt || shouldForceModal);

  useEffect(() => {
    if (isLocked && activeModule !== 'english') {
      setActiveModule('english');
    }
    if (pendingSentenceDebt && activeModule === 'english') {
      setActiveTab('vocab');
    }
  }, [isLocked, activeModule, pendingSentenceDebt, setActiveTab]);

  useEffect(() => {
    rotateEmbedSessionOnRouteChange();
  }, [activeModule]);

  useEffect(() => {
    const handleToggle = (e: Event) => {
      const customEvent = e as CustomEvent;
      if (customEvent.detail) {
        if (customEvent.detail.open !== undefined) {
          setIsRightPanelOpen(customEvent.detail.open);
        }
        if (customEvent.detail.tab) {
          setRightPanelTab(customEvent.detail.tab);
        }
        if (customEvent.detail.wordData !== undefined) {
          setHighlightedWordData(customEvent.detail.wordData);
        }
      }
    };

    window.addEventListener('toggle-right-panel', handleToggle);
    return () => window.removeEventListener('toggle-right-panel', handleToggle);
  }, []);

  useEffect(() => {
    const handleNavHistory = (e: Event) => {
      const customEvent = e as CustomEvent<{ historyId?: string }>;
      const historyId = customEvent.detail?.historyId;
      if (!historyId) return;
      sessionStorage.setItem('gt_focus_history_id', historyId);
      setActiveModule('gametheory');
    };
    window.addEventListener('navigate-game-theory-history', handleNavHistory);
    return () => window.removeEventListener('navigate-game-theory-history', handleNavHistory);
  }, []);

  useEffect(() => {
    const goListen = () => setActiveModule('listen');
    const goSpeak = () => setActiveModule('speak');
    const goDashboard = () => {
      if (activeModule !== 'english') setActiveModule('english');
      else setActiveTab('dashboard');
    };
    window.addEventListener('navigate-insight-listen', goListen);
    window.addEventListener('navigate-speak', goSpeak);
    window.addEventListener('open-uploaded-material', goDashboard);
    return () => {
      window.removeEventListener('navigate-insight-listen', goListen);
      window.removeEventListener('navigate-speak', goSpeak);
      window.removeEventListener('open-uploaded-material', goDashboard);
    };
  }, [activeModule, setActiveTab]);

  const handleLeftAreaClick = useCallback((e: React.MouseEvent) => {
    if (!isRightPanelOpen) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
      return;
    }
    const target = e.target as HTMLElement;
    const isInteractive = target.closest(
      'button, a, input, textarea, select, [role="button"], .interactive, .cursor-pointer'
    ) !== null;
    if (!isInteractive) {
      setIsRightPanelOpen(false);
    }
  }, [isRightPanelOpen]);

  const handleCloseRightPanel = useCallback(() => {
    setIsRightPanelOpen(false);
    window.dispatchEvent(new CustomEvent('toggle-right-panel', {
      detail: { open: false },
    }));
  }, []);

  return (
    <div className={`text-gray-900 h-screen overflow-hidden flex font-sans selection:bg-[#FF5722]/20 selection:text-[#FF5722] relative w-full transition-colors duration-300 ${bgEnabled ? 'bg-transparent' : 'bg-[#F8F9FA]'}`}>
      <ToastProvider />
      <NearHandoffHost />
      <AnchoredOverlayHost />

      <AnimatePresence>
        {pendingSentenceDebt && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="absolute top-0 left-0 w-full z-50 bg-[#FF5722] text-white px-4 py-2 flex items-center justify-center gap-2 text-xs font-bold shadow-md shadow-[#FF5722]/20 tracking-wider"
          >
            <span className="animate-pulse">⚠️</span>
            <span>词汇债务警告：您尚未完成 [ {pendingSentenceDebt} ] 的造句闭环，沙盘/写作权限已暂时锁定。</span>
          </motion.div>
        )}
      </AnimatePresence>

      <BackgroundOverlay />
      <TextHighlighter />

      <div
        onClick={handleLeftAreaClick}
        className={`h-screen flex overflow-hidden min-w-0 ${isRightPanelOpen ? 'flex-1' : 'w-full flex-1'}`}
      >
        <Sidebar
          isOpen={isSidebarOpen}
          toggleSidebar={toggleSidebar}
          selectedDate={selectedDate}
          onDateSelect={setSelectedDate}
          activeModule={activeModule}
          setActiveModule={setActiveModule}
          isLocked={isLocked}
          onLockTrigger={handleLockTrigger}
        />
        <MainContent
          selectedDate={selectedDate}
          activeModule={activeModule}
          setActiveModule={setActiveModule}
          isLocked={isLocked}
          onLockTrigger={handleLockTrigger}
          isFocusMode={isFocusMode}
          onToggleFocusMode={toggleFocusMode}
        />
      </div>

      <RightPanel
        isOpen={isRightPanelOpen}
        onClose={handleCloseRightPanel}
        activeTab={rightPanelTab}
        setActiveTab={setRightPanelTab}
        wordData={highlightedWordData}
      />

      <GlobalTaskCenter />
      <GlobalSettingsPanel currentUserId={currentUserId} onLogout={onLogout} />

      <CyberneticLockModal
        isOpen={isLockModalOpen && !shouldForceModal}
        onClose={() => setIsLockModalOpen(false)}
        theme={theme}
        oralCount={masteryData.oralCount}
        maxWriteScore={masteryData.maxWriteScore}
        emailCompleted={masteryData.emailCompleted}
        pendingSentenceDebt={pendingSentenceDebt}
      />

      <BiweeklyReviewModal
        isOpen={shouldForceModal || isReviewOpen}
        onClose={() => setIsReviewOpen(false)}
        isForce={shouldForceModal}
      />

      <motion.div
        className="fixed bottom-6 right-20 z-50"
        initial={{ scale: 0, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ delay: 1, type: 'spring', stiffness: 260, damping: 20 }}
      >
        <button
          onClick={toggleChatbot}
          className={`flex items-center gap-2 px-4 py-3 rounded-full shadow-lg transition-all duration-300 cursor-pointer font-bold text-xs tracking-wider border select-none ${
            isChatOpen
              ? 'bg-zinc-800 text-white border-zinc-700 hover:bg-zinc-950 hover:shadow-zinc-950/20'
              : 'bg-white text-emerald-700 border-emerald-100 hover:bg-emerald-50 hover:border-emerald-300 hover:shadow-emerald-600/10'
          }`}
        >
          {isChatOpen ? (
            <>
              <X className="w-4 h-4" />
              <span>关闭答疑</span>
            </>
          ) : (
            <>
              <HelpCircle className="w-4 h-4" />
              <span>答疑</span>
            </>
          )}
        </button>
      </motion.div>
    </div>
  );
}

export default function AuthenticatedApp({
  currentUserId,
  onLogout,
}: {
  currentUserId: string;
  onLogout: () => Promise<void>;
}) {
  return (
    <EnglishProvider>
      <TaskProvider>
        <Suspense
          fallback={(
            <div className="w-screen h-screen bg-canvas flex items-center justify-center">
              <div className="text-xs font-medium tracking-widest text-zinc-400">正在加载工作台…</div>
            </div>
          )}
        >
          <AppContent currentUserId={currentUserId} onLogout={onLogout} />
        </Suspense>
      </TaskProvider>
    </EnglishProvider>
  );
}
