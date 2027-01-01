import React, { useState, useEffect, memo, useRef } from 'react';
import { AnchoredPopover } from './overlays/AnchoredOverlayHost';
import { X, BrainCircuit, Globe, BookOpen, Volume2, ShieldCheck, HelpCircle, Check, Loader2, Clock, SlidersHorizontal, Maximize2, Minimize2, ExternalLink } from 'lucide-react';
import { getVocabByWord, getVocabItem, queryDictionaryWithCache, type VocabEntry } from '../services/vocabAPI';
import { EnEnBusinessView, EnZhBidirectionalView, ZhModernView } from './DictionaryPanel';
import MemoryAidPanel from './MemoryAidPanel';
import DifyAssistantFrame from './DifyAssistantFrame';
import { motion } from 'motion/react';
import SpeakButton from './SpeakButton';
import { getAccentPref, saveAccentPref, ACCENT_CHANGED_EVENT, sanitizeProfileContent, getAppUserId } from '../utils/profileHelper';
import {
  resetDifyChatbotSession,
  invalidateMemoryPackCache,
  getDifyEmbedInputOverrides,
  setDifyEmbedInputOverrides,
  prepareDifyAssistantIframe,
} from '../utils/difyChatbot';
import { playClick, playReveal, playSwitch } from '../utils/soundEffects';
import { GLOBAL_SPRING } from '../utils/motion';

type PanelWidthMode = 'standard' | 'wide' | 'full' | 'custom';

const RIGHT_PANEL_WIDTH_MODE_KEY = 'super_agent_right_panel_width_mode';
const RIGHT_PANEL_CUSTOM_PX_KEY = 'super_agent_right_panel_custom_px';
const MIN_PANEL_WIDTH_PX = 400;

function clampPanelWidthPx(px: number): number {
  const maxPx = typeof window !== 'undefined'
    ? Math.max(MIN_PANEL_WIDTH_PX, Math.round(window.innerWidth * 0.92))
    : 1280;
  return Math.max(MIN_PANEL_WIDTH_PX, Math.min(maxPx, Math.round(px)));
}

function readInitialWidthMode(): PanelWidthMode {
  try {
    const val = localStorage.getItem(RIGHT_PANEL_WIDTH_MODE_KEY);
    if (val === 'standard' || val === 'wide' || val === 'full' || val === 'custom') return val;
  } catch {}
  return 'standard';
}

function readInitialCustomWidth(): number {
  try {
    const raw = Number(localStorage.getItem(RIGHT_PANEL_CUSTOM_PX_KEY));
    if (Number.isFinite(raw) && raw >= MIN_PANEL_WIDTH_PX) return clampPanelWidthPx(raw);
  } catch {}
  return 760;
}

interface RightPanelProps {
  isOpen: boolean;
  onClose: () => void;
  activeTab: 'assistant' | 'context';
  setActiveTab: (tab: 'assistant' | 'context') => void;
  wordData: any;
}

function RightPanelComponent({ isOpen, onClose, activeTab, setActiveTab, wordData }: RightPanelProps) {

  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const [profile, setProfile] = useState(() => getAccentPref());
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const [showEmbedSettings, setShowEmbedSettings] = useState(false);
  const [embedAccount, setEmbedAccount] = useState('');
  const [embedMemoryPack, setEmbedMemoryPack] = useState('');

  const [localWordEntry, setLocalWordEntry] = useState<VocabEntry | null>(null);
  const [dictResult, setDictResult] = useState<any>(null);
  const [dictLoading, setDictLoading] = useState(false);
  // 首次真正打开助手 Tab 后再挂载 Dify iframe，随后保持常驻不随关闭卸载
  const [hasOpenedAssistant, setHasOpenedAssistant] = useState(false);
  const [widthMode, setWidthMode] = useState<PanelWidthMode>(() => readInitialWidthMode());
  const [customWidthPx, setCustomWidthPx] = useState<number>(() => readInitialCustomWidth());
  const [isResizing, setIsResizing] = useState(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [assistantUrl, setAssistantUrl] = useState('');
  const latestCustomPxRef = useRef(customWidthPx);
  latestCustomPxRef.current = customWidthPx;

  const persistWidthMode = (mode: PanelWidthMode) => {
    setWidthMode(mode);
    try {
      localStorage.setItem(RIGHT_PANEL_WIDTH_MODE_KEY, mode);
    } catch {}
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setIsDesktopViewport(window.innerWidth >= 1024);
      setCustomWidthPx((prev) => clampPanelWidthPx(prev));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onUrlReady = (event: Event) => {
      const url = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (url) setAssistantUrl(url);
    };
    const onAssistantOpen = (event: Event) => {
      const preferWide = Boolean((event as CustomEvent<{ preferWide?: boolean }>).detail?.preferWide);
      if (!preferWide) return;
      setWidthMode((prev) => {
        if (prev === 'standard') {
          try {
            localStorage.setItem(RIGHT_PANEL_WIDTH_MODE_KEY, 'wide');
          } catch {}
          return 'wide';
        }
        return prev;
      });
    };
    window.addEventListener('dify-assistant-url-ready', onUrlReady);
    window.addEventListener('dify-assistant-open', onAssistantOpen);
    return () => {
      window.removeEventListener('dify-assistant-url-ready', onUrlReady);
      window.removeEventListener('dify-assistant-open', onAssistantOpen);
    };
  }, []);

  // 全屏态按 Escape 优先退出全屏回到宽屏，避免误关整个对话面板
  useEffect(() => {
    if (!isOpen || activeTab !== 'assistant' || widthMode !== 'full') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        persistWidthMode('wide');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, activeTab, widthMode]);

  useEffect(() => {
    if (!isResizing) return;
    const onPointerMove = (e: PointerEvent) => {
      const next = clampPanelWidthPx(window.innerWidth - e.clientX);
      latestCustomPxRef.current = next;
      setCustomWidthPx(next);
      setWidthMode('custom');
    };
    const onPointerUp = () => {
      setIsResizing(false);
      try {
        localStorage.setItem(RIGHT_PANEL_WIDTH_MODE_KEY, 'custom');
        localStorage.setItem(RIGHT_PANEL_CUSTOM_PX_KEY, String(latestCustomPxRef.current));
      } catch {}
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [isResizing]);

  const handleCycleWidth = () => {
    playClick();
    if (widthMode === 'standard') {
      persistWidthMode('wide');
    } else if (widthMode === 'wide' || widthMode === 'custom') {
      persistWidthMode('full');
    } else {
      persistWidthMode('standard');
    }
  };

  const handleOpenExternal = async () => {
    playClick();
    try {
      const url = assistantUrl || await prepareDifyAssistantIframe(false);
      if (url) {
        setAssistantUrl(url);
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      console.error('[RightPanel] failed to open assistant externally', err);
    }
  };

  const isExpandedAssistant = activeTab === 'assistant' && isDesktopViewport;
  const panelWidthClass = !isExpandedAssistant || widthMode === 'standard'
    ? 'w-full max-w-[400px]'
    : widthMode === 'wide'
      ? 'w-[min(68vw,1080px)] max-w-none'
      : widthMode === 'full'
        ? 'w-[92vw] max-w-none'
        : 'max-w-none';
  const panelWidthStyle = isExpandedAssistant && widthMode === 'custom'
    ? { width: `${clampPanelWidthPx(customWidthPx)}px` }
    : undefined;
  const widthToggleLabel = widthMode === 'standard' ? '宽屏' : widthMode === 'full' ? '还原' : '全屏';
  const widthToggleTitle = widthMode === 'standard'
    ? '切换为宽屏（约 68% 视宽，完整展示对比表）'
    : widthMode === 'full'
      ? '还原为标准窄栏（400px）'
      : '切换为全屏（92% 视宽）';

  useEffect(() => {
    if (isOpen && activeTab === 'assistant') {
      setHasOpenedAssistant(true);
    }
  }, [isOpen, activeTab]);

  useEffect(() => {
    const handleVocabUpdate = async () => {
      if (!wordData?.word) return;
      try {
        const found = await getVocabByWord(wordData.word);
        if (found?.id) {
          const item = await getVocabItem(found.id).catch(() => found);
          setLocalWordEntry(item || found);
        } else {
          setLocalWordEntry(null);
        }
      } catch (e) {
        console.error(e);
      }
    };
    window.addEventListener('vocab-updated', handleVocabUpdate);
    return () => window.removeEventListener('vocab-updated', handleVocabUpdate);
  }, [wordData]);

  useEffect(() => {
    const word = typeof wordData?.word === 'string' ? wordData.word.trim() : '';
    if (!isOpen || !word) {
      if (!word) {
        setLocalWordEntry(null);
        setDictResult(null);
        setDictLoading(false);
      }
      return;
    }

    let cancelled = false;

    // 沉浸式等入口可注入与完整解密仓相同的词典结果，优先采用，避免只显示「待复习补充」
    const preload = wordData?.dictPreload;
    if (preload?.ok && preload?.payload) {
      setDictResult(preload);
      setDictLoading(false);
    }

    const loadData = async () => {
      if (!preload?.ok) {
        setDictResult(null);
        setDictLoading(true);
      }
      try {
        const found = await getVocabByWord(word);
        if (cancelled) return;
        if (found?.id) {
          const item = await getVocabItem(found.id).catch(() => found);
          if (cancelled) return;
          setLocalWordEntry(item || found);
        } else {
          setLocalWordEntry(null);
        }
      } catch (err) {
        console.error('Failed to search local word database:', err);
        if (!cancelled) setLocalWordEntry(null);
      }

      // 已有有效 preload 时不再重复打断 UI；后台仍可刷新
      try {
        let res = await queryDictionaryWithCache({
          word,
          dictType: 'en_en_business',
        });
        if (cancelled) return;
        if (!(res && res.ok)) {
          res = await queryDictionaryWithCache({
            word,
            dictType: 'en_zh_bidirectional',
          });
        }
        if (cancelled) return;
        if (res && res.ok) {
          setDictResult(res);
        } else if (!preload?.ok) {
          setDictResult(null);
        }
      } catch (err) {
        console.error('Failed to query dictionary for RightPanel:', err);
        if (!cancelled && !preload?.ok) setDictResult(null);
      } finally {
        if (!cancelled) setDictLoading(false);
      }
    };

    loadData();
    return () => {
      cancelled = true;
    };
  }, [isOpen, wordData?.word, wordData?.dictPreload]);

  const [bgEnabled, setBgEnabled] = useState(
    localStorage.getItem('super_agent_bg_enabled') !== 'false'
  );

  useEffect(() => {
    const handleSettingsChange = () => {
      setBgEnabled(localStorage.getItem('super_agent_bg_enabled') !== 'false');
    };
    window.addEventListener('global-settings-changed', handleSettingsChange);
    return () => window.removeEventListener('global-settings-changed', handleSettingsChange);
  }, []);

  // 监听打开状态触发纸张翻页音效
  useEffect(() => {
    if (isOpen) {
      playReveal();
    }
  }, [isOpen]);

  const handleTabChange = (tab: 'assistant' | 'context') => {
    if (activeTab !== tab) {
      playSwitch(); // 切换 Tab
      setActiveTab(tab);
    }
  };

  const profileLabel = (() => {
    if (!profile) return '默认';
    const locale = profile.match(/英国\s*\(UK\)|美国\s*\(US\)/)?.[0];
    const clean = sanitizeProfileContent(profile);
    if (locale) return locale;
    if (!clean) return '已自定义';
    return clean.length > 12 ? `${clean.slice(0, 10)}…` : clean;
  })();

  useEffect(() => {
    const handleProfileChange = () => {
      setProfile(getAccentPref());
      invalidateMemoryPackCache();
    };
    window.addEventListener(ACCENT_CHANGED_EVENT, handleProfileChange);
    window.addEventListener("global-profile-changed", handleProfileChange);
    return () => {
      window.removeEventListener(ACCENT_CHANGED_EVENT, handleProfileChange);
      window.removeEventListener("global-profile-changed", handleProfileChange);
    };
  }, []);

  const openEmbedSettings = () => {
    const overrides = getDifyEmbedInputOverrides();
    setEmbedAccount(getAppUserId());
    setEmbedMemoryPack(overrides.memory_pack || '');
    setShowEmbedSettings(true);
  };

  const saveEmbedSettings = () => {
    setDifyEmbedInputOverrides({
      memory_pack: embedMemoryPack,
    });
    setShowEmbedSettings(false);
  };

  return (
    <>
      {isOpen && <div className="hidden lg:block w-[400px] shrink-0 h-screen" aria-hidden />}
      <motion.aside
        initial={false}
        animate={{ x: 0 }}
        transition={GLOBAL_SPRING}
        style={panelWidthStyle}
        className={`motion-layer fixed top-0 right-0 h-screen ${panelWidthClass} border-l border-zinc-150 bg-gradient-to-b ${bgEnabled ? 'from-zinc-50/70 to-white/60' : 'from-zinc-50 to-white'} backdrop-blur-md flex flex-col ${isExpandedAssistant && widthMode !== 'standard' ? 'shadow-[-24px_0_60px_rgba(0,0,0,0.12)]' : 'shadow-[-16px_0_40px_rgba(0,0,0,0.015)]'} overflow-hidden transform-gpu will-change-transform ${isResizing ? '' : 'transition-[width] duration-200 ease-out'} ${isOpen ? 'z-[var(--overlay-z-panel)]' : 'invisible pointer-events-none z-0'}`}
        aria-hidden={!isOpen}
      >
          {/* 左边缘拖拽调宽手柄（仅桌面端助手 Tab 可用） */}
          {activeTab === 'assistant' && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整助手面板宽度"
              data-testid="right-panel-resize-handle"
              onPointerDown={(e) => {
                e.preventDefault();
                setIsResizing(true);
              }}
              className="hidden lg:flex absolute left-0 top-0 bottom-0 w-2 -translate-x-[1px] z-40 cursor-col-resize items-center justify-center group"
              title="拖动调整助手面板宽度"
            >
              <div className={`w-[3px] h-full transition-colors ${isResizing ? 'bg-[#FF5722]' : 'bg-transparent group-hover:bg-[#FF5722]/70'}`} />
              <div className={`absolute w-1 h-10 rounded-full transition-opacity ${isResizing ? 'bg-[#FF5722] opacity-100' : 'bg-zinc-400 opacity-0 group-hover:opacity-100'}`} />
            </div>
          )}

          {/* 头部 Tab 区域（双层结构：避免 400px 面板内 Tab 与工具按钮重叠） */}
          <div className={`border-b border-zinc-200 ${bgEnabled ? 'bg-white/60' : 'bg-white'} shrink-0 transition-colors duration-300 min-w-0`}>
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 min-w-0">
              <div className="flex items-center gap-1 min-w-0">
                <button
                  onClick={() => handleTabChange('assistant')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider transition cursor-pointer shrink-0 ${
                    activeTab === 'assistant'
                      ? 'bg-[#202124] text-white'
                      : 'text-gray-400 hover:text-gray-700 hover:bg-gray-100'
                  }`}
                >
                  <BrainCircuit className="w-3.5 h-3.5" />
                  全局 AI 助手
                </button>
                <button
                  onClick={() => handleTabChange('context')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider transition cursor-pointer shrink-0 ${
                    activeTab === 'context'
                      ? 'bg-[#202124] text-white'
                      : 'text-gray-400 hover:text-gray-700 hover:bg-gray-100'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" />
                  词义解析
                </button>
              </div>

              <button
                onClick={() => {
                  playClick();
                  onClose();
                }}
                className="p-1 rounded-full text-gray-400 hover:bg-gray-100 hover:text-[#FF5722] transition cursor-pointer shrink-0"
                title="收起分析舱"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 px-4 py-2 border-t border-zinc-100 bg-zinc-50/60 min-w-0">
              <div className="relative flex items-center min-w-0 max-w-[160px]">
                <button
                  ref={profileButtonRef}
                  onClick={() => setShowProfileMenu(!showProfileMenu)}
                  aria-expanded={showProfileMenu}
                  aria-haspopup="dialog"
                  title={profile ? `画像: ${profile}` : '画像: 默认'}
                  className="h-7 max-w-full px-2.5 rounded-full border border-gray-150 bg-white/80 backdrop-blur-md shadow-sm hover:shadow-md transition-all flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-gray-650 cursor-pointer min-w-0"
                >
                  <Globe className="w-3 h-3 text-indigo-500 shrink-0" />
                  <span className="truncate">画像: {profileLabel}</span>
                </button>

                <AnchoredPopover anchor={profileButtonRef.current} open={showProfileMenu} onClose={() => setShowProfileMenu(false)} className="w-48 bg-white/90 backdrop-blur-lg border border-gray-100 rounded-2xl shadow-xl p-1.5">
                      {[
                        { label: '英国 (UK)', value: '英国 (UK)', desc: '英式拼写及口音标准' },
                        { label: '美国 (US)', value: '美国 (US)', desc: '美式拼写及口音标准' },
                        { label: '未设定 (默认)', value: '', desc: '不进行特定倾向限制' }
                      ].map((item) => (
                        <button
                          key={item.value}
                          onClick={() => {
                            saveAccentPref(item.value);
                            setShowProfileMenu(false);
                          }}
                          className="w-full flex flex-col items-start p-2 rounded-xl text-left transition hover:bg-slate-50 cursor-pointer"
                        >
                          <div className="flex items-center justify-between w-full">
                            <span className="text-[10px] font-black uppercase tracking-wider text-slate-800">
                              {item.label}
                            </span>
                            {profile === item.value && <Check className="w-3 h-3 text-indigo-600" />}
                          </div>
                          <span className="text-[8px] text-gray-400 font-medium mt-0.5">
                            {item.desc}
                          </span>
                        </button>
                      ))}
                </AnchoredPopover>
              </div>

              {activeTab === 'assistant' && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid="right-panel-width-toggle"
                    aria-label={widthToggleTitle}
                    onClick={handleCycleWidth}
                    className="hidden lg:inline-flex items-center gap-1 h-7 px-2.5 rounded-full border border-gray-150 bg-white/80 text-[9px] font-black uppercase tracking-wider text-gray-600 hover:text-[#FF5722] hover:border-[#FF5722]/30 transition cursor-pointer whitespace-nowrap"
                    title={widthToggleTitle}
                  >
                    {widthMode === 'full' ? (
                      <Minimize2 className="w-3 h-3" />
                    ) : (
                      <Maximize2 className="w-3 h-3" />
                    )}
                    {widthToggleLabel}
                  </button>
                  <button
                    type="button"
                    data-testid="right-panel-open-external"
                    aria-label="在新标签页满屏打开对话"
                    onClick={() => void handleOpenExternal()}
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full border border-gray-150 bg-white/80 text-[9px] font-black uppercase tracking-wider text-gray-600 hover:text-[#1C64F2] hover:border-[#1C64F2]/30 transition cursor-pointer whitespace-nowrap"
                    title="在新标签页满屏打开对话"
                  >
                    <ExternalLink className="w-3 h-3" />
                    新窗
                  </button>
                  <button
                    ref={settingsButtonRef}
                    type="button"
                    onClick={() => {
                      playClick();
                      openEmbedSettings();
                    }}
                    className="h-7 px-2.5 rounded-full border border-gray-150 bg-white/80 text-[9px] font-black uppercase tracking-wider text-gray-500 hover:text-[#1C64F2] hover:border-[#1C64F2]/30 transition cursor-pointer whitespace-nowrap"
                    title="修改登录账号或记忆包"
                  >
                    对话设置
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      playClick();
                      resetDifyChatbotSession();
                    }}
                    className="h-7 px-2.5 rounded-full border border-gray-150 bg-white/80 text-[9px] font-black uppercase tracking-wider text-gray-500 hover:text-[#1C64F2] hover:border-[#1C64F2]/30 transition cursor-pointer whitespace-nowrap"
                    title="清除本地过期会话并重新开始"
                  >
                    新对话
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 内容区域：助手 iframe 常驻，切换词义解析时只隐藏不卸载 */}
          <div className="flex-1 overflow-hidden min-h-0 bg-white relative">
            {isResizing && (
              <div className="absolute inset-0 z-30 cursor-col-resize bg-transparent" aria-hidden />
            )}
            <div
              className={`w-full h-full ${
                activeTab === 'assistant' ? '' : 'invisible pointer-events-none absolute inset-0'
              } ${isResizing ? 'pointer-events-none' : ''}`}
            >
              {hasOpenedAssistant && <DifyAssistantFrame refreshKey={profile} />}
            </div>
            {activeTab === 'context' && (
              <div className="w-full h-full overflow-y-auto p-5 space-y-6">
                    {!wordData ? (
                      <div className="flex flex-col items-center justify-center py-20 text-center text-gray-400 px-4">
                        <BookOpen className="w-12 h-12 mb-3 text-gray-300 stroke-[1.5]" />
                        <div className="font-bold text-xs uppercase tracking-widest text-gray-600 mb-1">
                          词义解析就绪
                        </div>
                        <p className="text-[11px] leading-relaxed max-w-[240px]">
                          在左侧主工作区选中任意英文商务词汇，系统将自动调取深层商业洞察并在此呈现。
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-5 animate-[fadeIn_0.3s_ease]">
                        {/* 词条头部 */}
                        <div className="bg-[#FF5722]/5 border border-[#FF5722]/10 rounded-2xl p-5 relative overflow-hidden">
                          <div className="absolute top-0 right-0 w-16 h-16 bg-gradient-to-bl from-[#FF5722]/10 to-transparent rounded-bl-full"></div>
                          <div className="flex items-center gap-2 mb-1">
                            <span className="text-[9px] font-black uppercase tracking-widest bg-[#FF5722] text-white px-2 py-0.5 rounded">
                              已解密
                            </span>
                            <span className="text-[9px] font-bold text-gray-400">
                              来源: {wordData.source || '划词收录'}
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <div>
                              <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                                {wordData.word}
                              </h2>
                              {wordData.phonetic && (
                                <span className="text-xs text-gray-400 font-mono block">
                                  /{wordData.phonetic}/
                                </span>
                              )}
                              {localWordEntry && localWordEntry.next_review_date <= Date.now() && (
                                <div className="inline-flex items-center gap-1 mt-2 px-2 py-0.5 rounded-full bg-amber-50 text-amber-600 border border-amber-200 text-[10px] font-bold">
                                  <Clock className="w-3 h-3" />
                                  <span>今日待复习</span>
                                </div>
                              )}
                            </div>
                            <SpeakButton
                              text={wordData.word}
                              className="w-9 h-9 bg-white border border-gray-100 text-gray-600 shadow-sm"
                            />
                          </div>
                        </div>

                        {/* 字典详情融合 */}
                        {dictLoading ? (
                          <div className="flex flex-col items-center justify-center py-10">
                            <Loader2 className="w-6 h-6 text-[#FF5722] animate-spin mb-2" />
                            <span className="text-[10px] text-gray-400 font-bold uppercase tracking-wider">正在加载商业词典…</span>
                          </div>
                        ) : dictResult && dictResult.ok && dictResult.payload ? (
                          <div className="border border-gray-100 rounded-2xl p-4 bg-white shadow-sm space-y-4">
                            {dictResult.type === 'en_en_business' && (
                              <EnEnBusinessView payload={dictResult.payload} query={wordData.word} />
                            )}
                            {dictResult.type === 'en_zh_bidirectional' && (
                              <EnZhBidirectionalView payload={dictResult.payload} query={wordData.word} />
                            )}
                            {dictResult.type === 'zh_modern' && (
                              <ZhModernView payload={dictResult.payload} query={wordData.word} />
                            )}
                          </div>
                        ) : (
                          /* 保底降级显示 */
                          <div className="space-y-5">
                            {/* 核心释义 */}
                            <div className="space-y-2">
                              <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center gap-1.5">
                                <span className="w-1 h-3 bg-[#FF5722] rounded-full"></span>
                                核心释义
                              </div>
                              <div className="bg-slate-50 border border-slate-100 rounded-xl p-4 text-xs text-gray-800 leading-relaxed font-semibold">
                                {(!wordData.meaning || wordData.meaning === '待复习补充')
                                  ? '词典结果暂未返回，请稍后重试或从生词本再次打开该词。'
                                  : wordData.meaning}
                              </div>
                            </div>

                            {/* 英文定义 */}
                            {wordData.definition_en && (
                              <div className="space-y-2">
                                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center justify-between">
                                  <span className="flex items-center gap-1.5">
                                    <span className="w-1 h-3 bg-blue-500 rounded-full"></span>
                                    English Definition
                                  </span>
                                  <SpeakButton text={wordData.definition_en} className="w-6 h-6 border-none bg-transparent hover:bg-slate-100" iconClassName="w-3.5 h-3.5" />
                                </div>
                                <div className="bg-white border border-gray-100 rounded-xl p-4 text-xs text-gray-600 leading-relaxed font-medium">
                                  {wordData.definition_en}
                                </div>
                              </div>
                            )}

                            {/* 商务注解 */}
                            {wordData.business_note && (
                              <div className="space-y-2">
                                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center justify-between">
                                  <span className="flex items-center gap-1.5">
                                    <span className="w-1 h-3 bg-[var(--color-accent)] rounded-full"></span>
                                    Business Context / 商务注解
                                  </span>
                                  <SpeakButton text={wordData.business_note} className="w-6 h-6 border-none bg-transparent hover:bg-slate-100" iconClassName="w-3.5 h-3.5" />
                                </div>
                                <div className="bg-[var(--color-accent)]/5 border border-[var(--color-accent)]/20 text-[var(--color-brand)] rounded-xl p-4 text-xs leading-relaxed italic font-medium">
                                  {wordData.business_note}
                                </div>
                              </div>
                            )}

                            {/* 应用场景 */}
                            {wordData.examples && wordData.examples.length > 0 && (
                              <div className="space-y-2">
                                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center gap-1.5">
                                  <span className="w-1 h-3 bg-[#FF5722] rounded-full"></span>
                                  Usage Scenarios / 应用场景
                                </div>
                                <div className="space-y-2">
                                  {wordData.examples.map((ex, index) => (
                                    <div
                                      key={index}
                                      className="bg-slate-50 border border-slate-100/70 p-3.5 rounded-xl text-xs text-gray-600 leading-relaxed relative pl-6 pr-10 font-medium"
                                    >
                                      <span className="absolute left-2.5 top-4 w-1.5 h-1.5 bg-blue-400 rounded-full"></span>
                                      {ex}
                                      <SpeakButton
                                        text={ex}
                                        className="absolute right-2 top-2 w-6 h-6 border-none bg-transparent hover:bg-slate-200"
                                        iconClassName="w-3.5 h-3.5"
                                      />
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {/* 生词本记忆辅助融合 */}
                        {localWordEntry && (
                          <div className="border-t border-gray-150 pt-5 mt-5">
                            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest mb-3 flex items-center gap-1.5">
                              <BrainCircuit className="w-3.5 h-3.5 text-emerald-500 animate-pulse" />
                              生词记忆辅助
                            </h3>
                            <MemoryAidPanel wordId={localWordEntry.id} wordText={wordData.word} />
                          </div>
                        )}

                        {/* 安全状态提醒 */}
                        <div className="pt-4 border-t border-gray-100 flex items-center gap-2 text-[10px] text-gray-400">
                          <ShieldCheck className="w-4 h-4 text-emerald-500" />
                          已保存并加入生词本
                        </div>
                      </div>
                    )}
              </div>
            )}
          </div>
        </motion.aside>
      <AnchoredPopover anchor={settingsButtonRef.current} open={showEmbedSettings && isOpen} onClose={() => setShowEmbedSettings(false)} className="w-[min(24rem,calc(100vw-1.5rem))] rounded-2xl bg-white p-5 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-black text-gray-800">
                <SlidersHorizontal className="h-4 w-4 text-[#1C64F2]" />
                对话设置
              </div>
              <button
                type="button"
                onClick={() => setShowEmbedSettings(false)}
                className="rounded-full p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700"
                title="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label className="mb-3 block">
              <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-gray-500">
                当前登录账号（只读）
              </span>
              <input
                value={embedAccount}
                readOnly
                className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm outline-none focus:border-[#1C64F2]"
                placeholder="默认使用当前登录账号"
              />
            </label>
            <label className="mb-4 block">
              <span className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-gray-500">
                结构化记忆包（选填）
              </span>
              <textarea
                value={embedMemoryPack}
                onChange={(e) => setEmbedMemoryPack(e.target.value)}
                rows={4}
                className="w-full resize-none rounded-xl border border-gray-200 px-3 py-2 text-sm outline-none focus:border-[#1C64F2]"
                placeholder="留空时使用「专属复盘与弱点扫描」的当前短板画像"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowEmbedSettings(false)}
                className="rounded-xl px-3 py-2 text-xs font-bold text-gray-500 hover:bg-gray-100"
              >
                取消
              </button>
              <button
                type="button"
                onClick={saveEmbedSettings}
                className="rounded-xl bg-[#1C64F2] px-3 py-2 text-xs font-bold text-white hover:bg-[#1557d0]"
              >
                保存并重新打开
              </button>
            </div>
      </AnchoredPopover>
    </>
  );
}

const RightPanel = memo(RightPanelComponent);
export default RightPanel;

