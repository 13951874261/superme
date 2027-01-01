import React, { useState, useEffect, useRef, useCallback } from 'react';
import { learnGet, learnSet, learnRemove } from '../../../../utils/learnLocal';
import { createPortal } from 'react-dom';
import { Target, AlertTriangle, CheckCircle2, Loader2, Zap, Volume2, BookOpen, RefreshCw, FileText, Trash2, Plus, ChevronUp, ChevronDown, AlertCircle } from 'lucide-react';
import { useEnglishContext, getThemeOptions, StageTrack } from '../context/EnglishContext';
import StrategicRoadmap from './StrategicRoadmap';
import CustomThemeModal from './CustomThemeModal';
import { ThemeGateway } from './dashboard/ThemeGateway';
import { ArsenalPanel, GenreType } from './dashboard/ArsenalPanel';
import { IntelBriefing } from './dashboard/IntelBriefing';
import { DailyBriefingCard } from './dashboard/DailyBriefingCard';
import { ImmersiveReader } from './dashboard/ImmersiveReader';
import { SOPGuide } from './dashboard/SOPGuide';
import { StayAnalysisPanel } from './dashboard/StayAnalysisPanel';
import MaterialUploader from '../../../MaterialUploader';
import Confetti from '../../../Confetti';
import { playSuccess, playError, playScan } from '../../../../utils/soundEffects';
import { checkThemeMastery, setThemeFocus } from '../../../../services/trainingAPI';
import { getAppUserId } from '../../../../utils/profileHelper';
import { lookupVocabWords, getVocabItem, queryDictionaryWithCache, peekDictionaryCache, batchGlossTerms, type GlossEntry } from '../../../../services/vocabAPI';
import { useVocabCollect } from '../../../../hooks/useVocabCollect';
import { VOCAB_ZONE_LABEL, type VocabCategory } from '../../../../utils/vocabZoneLabels';
import { notifyBackgroundHandoff } from '../../../../utils/backgroundHandoff';
import SpeakButton, { speakEnglish } from '../../../SpeakButton';
import { useTask } from '../../../TaskContext';

import { VOICE_OPTIONS } from '../../../../config/voices';


const EMPTY_ARTICLE_NOTICE = '暂无今日长文，请点击「查询/生成今日长文」生成';

const safeToStr = (item: any) => (typeof item === 'string' ? item : (item?.word || item?.phrase || item?.text || String(item || ''))).trim();

/**
 * 判断词条是否已具备完整词汇矩阵。
 * 自动翻译缓存也会把词句写入生词库，因此仅凭"库里有这条"不能算已收录，
 * 必须矩阵（释义 + 记忆节点 + 高管 SOP）齐备才视为收录完成。
 */
const isVocabMatrixReady = (payload: any): boolean => {
  if (!payload) return false;
  if (payload.matrix_generated_at) return true;
  const hasNodes = (Array.isArray(payload.synonyms) && payload.synonyms.length > 0)
    || (Array.isArray(payload.collocations) && payload.collocations.length > 0);
  const hasSop = !!payload.executive_sop?.register;
  return hasNodes && hasSop;
};

export default function DashboardTab() {
  const {
    stage, setStage,
    theme, setTheme,
    masteryData,
    themeSwitchError, setThemeSwitchError,
    pronunciationNotes, setPronunciationNotes,
    grammarNotes, setGrammarNotes,
    impromptuPassed,
    inlineNotice, noticeAnchor, activeTab, setActiveTab, showNotice,
    customThemes, setCustomThemes, refreshCustomThemes,
    masteredThemes,
    practicedThemes,
    stayStats,
  } = useEnglishContext();
  const {
    collect: collectVocab,
    getCollectingZone: getVocabCollectingZone,
    getQueuedZone: getVocabQueuedZone,
  } = useVocabCollect({
    notify: (message, type) => showNotice('dashboard', message, type),
  });
  const { addTask, startPolling } = useTask();

  const [isCustomThemeModalOpen, setIsCustomThemeModalOpen] = useState(false);
  const [isSopExpanded, setIsSopExpanded] = useState(false);
  const autoGenerateLockRef = useRef(false);
  const currentCustomTheme = customThemes?.find(c => (c.displayName || c.themeName) === theme);

  // 主题锁定机制 - 单一数据源
  // 与 EnglishContext.tsx 中 isMastered 判定保持一致：
  //   口语 >= 10 轮 && 写作最高分 >= 8 分 && emailCompleted

  // 公共主题锁定校验：返回 true 表示放行，false 表示已被锁定（错误信息已写入）
  const runMasteryGate = async (): Promise<boolean> => {
    // 彻底解除强制锁定校验，直接放行，但依然静默调用以拉取最新通关进度
    setThemeSwitchError(null);
    void checkThemeMastery(theme).catch(() => {});
    return true;
  };

  const handleTrackChange = async (newTrack: 'business' | 'all') => {
    // 政商务 / 全场景轨道可自由切换，不做通关锁定；主题切换仍走 runMasteryGate
    if (newTrack === stage) {
      setThemeSwitchError(null);
      return;
    }

    setThemeSwitchError(null);
    setStage(newTrack);
    
    // 切换轨道时自动跳转到该轨道的第一个场景，让用户能立即试用新场景内容
    const options = getThemeOptions(newTrack);
    const isFirstInNewTrack = !options.find(o => o.value === theme);
    if (isFirstInNewTrack || options.indexOf(options.find(o => o.value === theme)!) < 0) {
      // 自动选择该轨道的第一个主题
      const newTheme = options[0].value;
      setTheme(newTheme);
      await setThemeFocus({ theme: newTheme }).catch(() => {});
    }
  };

  const [isAutoGenerating, setIsAutoGenerating] = useState(false);
  const [isBackgroundGenerating, setIsBackgroundGenerating] = useState(false);
  const [isClearingAndReGenerating, setIsClearingAndReGenerating] = useState(false);
  const [isDeletingTheme, setIsDeletingTheme] = useState(false);
  const [showConfetti, setShowConfetti] = useState(false);
  const [quotaStatus, setQuotaStatus] = useState<{
    wordsUsed: number;
    wordsLimit: number;
    phrasesUsed: number;
    phrasesLimit: number;
    wordsLeft: number;
    phrasesLeft: number;
  } | null>(null);

  const [generatedArticle, setGeneratedArticle] = useState<string>(() => {
    return learnGet('super_agent_last_generated_article') || '';
  });
  const [extractedWords, setExtractedWords] = useState<string[]>(() => {
    try {
      return JSON.parse(learnGet('super_agent_last_generated_words') || '[]');
    } catch {
      return [];
    }
  });
  const [extractedPhrases, setExtractedPhrases] = useState<string[]>(() => {
    try {
      return JSON.parse(learnGet('super_agent_last_generated_phrases') || '[]');
    } catch {
      return [];
    }
  });
  const [extractedSentences, setExtractedSentences] = useState<string[]>(() => {
    try {
      return JSON.parse(learnGet('super_agent_last_generated_sentences') || '[]');
    } catch {
      return [];
    }
  });

  const readStoredArray = (key: string): string[] => {
    try {
      const parsed = JSON.parse(learnGet(key) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const readStoredMeanings = (key: string): Record<string, GlossEntry> => {
    try {
      const parsed = JSON.parse(learnGet(key) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };

  const normalizeMeaningsMap = (raw: any): Record<string, GlossEntry> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, GlossEntry> = {};
    for (const [k, v] of Object.entries(raw)) {
      const key = String(k || '').toLowerCase().trim();
      const meaning = typeof v === 'string' ? v.trim() : String((v as any)?.meaning || '').trim();
      if (!key || !meaning) continue;
      const phonetic = typeof v === 'object' && (v as any)?.phonetic ? String((v as any).phonetic).trim() : '';
      out[key] = phonetic ? { meaning, phonetic } : { meaning };
    }
    return out;
  };

  const [briefingTab, setBriefingTab] = useState<'longform' | 'material'>('longform');
  const [extractedMeanings, setExtractedMeanings] = useState<Record<string, GlossEntry>>(() =>
    readStoredMeanings('super_agent_last_generated_meanings')
  );
  const [materialArticle, setMaterialArticle] = useState<string>(() => learnGet('super_agent_material_article') || '');
  const [materialWords, setMaterialWords] = useState<string[]>(() => readStoredArray('super_agent_material_words'));
  const [materialPhrases, setMaterialPhrases] = useState<string[]>(() => readStoredArray('super_agent_material_phrases'));
  const [materialSentences, setMaterialSentences] = useState<string[]>(() => readStoredArray('super_agent_material_sentences'));
  const [materialMeanings, setMaterialMeanings] = useState<Record<string, GlossEntry>>(() =>
    readStoredMeanings('super_agent_material_meanings')
  );
  const [materialSource, setMaterialSource] = useState<string>(() => learnGet('super_agent_material_source') || '上传材料');

  const [intelSource, setIntelSource] = useState<string>(() => {
    return learnGet('super_agent_intel_source') || '每日系统生成';
  });

  const [isArticleExpanded, setIsArticleExpanded] = useState(false);

  // 题材、难度等级与时长控制
  const [cefrLevel, setCefrLevel] = useState<'A2' | 'B1' | 'B2' | 'C1'>('B1');
  const [genre, setGenre] = useState<GenreType>('meeting');
  const [duration, setDuration] = useState<'1' | '15' | '25' | '35'>('1');

  // 沉浸式阅读空间状态
  const [isImmersiveOpen, setIsImmersiveOpen] = useState(false);
  const [immersiveTheme, setImmersiveTheme] = useState<'paper' | 'parchment' | 'dark'>('parchment');
  const [immersiveFontSize, setImmersiveFontSize] = useState<'base' | 'lg' | 'xl'>('lg');
  const [selectedWord, setSelectedWord] = useState('');
  const [isAddingSelected, setIsAddingSelected] = useState(false);
  const [customText, setCustomText] = useState('');
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);

  // 全局发音角色状态同步
  const [selectedVoice, setSelectedVoice] = useState<string>(() => {
    return localStorage.getItem('super_agent_default_voice') || 'en-GB-LibbyNeural';
  });

  useEffect(() => {
    const handleVoiceChange = () => {
      setSelectedVoice(localStorage.getItem('super_agent_default_voice') || 'en-GB-LibbyNeural');
    };
    window.addEventListener('global-voice-changed', handleVoiceChange);
    return () => window.removeEventListener('global-voice-changed', handleVoiceChange);
  }, []);

  // 自定义场景后台级联删除完成/失败：刷新列表；失败则恢复选项
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (detail.status === 'failed') {
        const snap = detail.themeSnapshot;
        if (snap?.id) {
          setCustomThemes((prev) => {
            if (prev.some((t) => t.id === snap.id)) return prev;
            return [{
              id: snap.id,
              themeName: snap.themeName || snap.theme_name || '',
              displayName: snap.displayName || snap.display_name || '',
              associatedFile: snap.associatedFile || snap.associated_file || '',
              difyDocumentId: snap.difyDocumentId || snap.dify_document_id || '',
              difyDatasetId: snap.difyDatasetId || snap.dify_dataset_id || '',
              extractedKeywords: snap.extractedKeywords || [],
              source: 'custom' as const,
              createdAt: snap.createdAt || snap.created_at || Date.now(),
            }, ...prev];
          });
        }
        if (detail.error) console.error('场景后台删除失败:', detail.error);
        showNotice(
          'dashboard',
          '删除失败，已把该场景加回列表，请稍后重试',
          'error'
        );
        return;
      }
      void refreshCustomThemes();
      if (detail.status === 'completed') {
        showNotice(
          'dashboard',
          detail.message || '场景及相关学习资料已清理',
          'success'
        );
      }
    };
    window.addEventListener('custom-theme-delete-finished', handler);
    return () => window.removeEventListener('custom-theme-delete-finished', handler);
  }, [refreshCustomThemes, setCustomThemes, showNotice]);

  // 监听 intel-data-refreshed 事件，触发情报面板即时更新
  useEffect(() => {
    const handleIntelRefresh = () => {
      const article = learnGet('super_agent_last_generated_article') || '';
      setGeneratedArticle(article);
      setExtractedWords(JSON.parse(learnGet('super_agent_last_generated_words') || '[]'));
      setExtractedPhrases(JSON.parse(learnGet('super_agent_last_generated_phrases') || '[]'));
      setExtractedSentences(JSON.parse(learnGet('super_agent_last_generated_sentences') || '[]'));
      setExtractedMeanings(readStoredMeanings('super_agent_last_generated_meanings'));
      setIntelSource(learnGet('super_agent_intel_source') || '每日系统生成');
      if (article) setBriefingTab('longform');
    };

    window.addEventListener('intel-data-refreshed', handleIntelRefresh);
    return () => window.removeEventListener('intel-data-refreshed', handleIntelRefresh);
  }, []);

  const refreshMaterialData = useCallback(() => {
    setMaterialArticle(learnGet('super_agent_material_article') || '');
    setMaterialWords(readStoredArray('super_agent_material_words'));
    setMaterialPhrases(readStoredArray('super_agent_material_phrases'));
    setMaterialSentences(readStoredArray('super_agent_material_sentences'));
    setMaterialMeanings(readStoredMeanings('super_agent_material_meanings'));
    setMaterialSource(learnGet('super_agent_material_source') || '上传材料');
  }, []);

  useEffect(() => {
    const applyMaterial = () => {
      refreshMaterialData();
      setBriefingTab('material');
    };
    window.addEventListener('material-data-refreshed', applyMaterial);
    return () => window.removeEventListener('material-data-refreshed', applyMaterial);
  }, [refreshMaterialData]);

  const refreshIntelData = useCallback(() => {
    setGeneratedArticle(learnGet('super_agent_last_generated_article') || '');
    setExtractedWords(JSON.parse(learnGet('super_agent_last_generated_words') || '[]'));
    setExtractedPhrases(JSON.parse(learnGet('super_agent_last_generated_phrases') || '[]'));
    setExtractedSentences(JSON.parse(learnGet('super_agent_last_generated_sentences') || '[]'));
    setExtractedMeanings(readStoredMeanings('super_agent_last_generated_meanings'));
    setIntelSource(learnGet('super_agent_intel_source') || '每日系统生成');
  }, []);

  useEffect(() => {
    const openTarget = (rawTab?: string | null, shouldScroll = true) => {
      const target = rawTab === 'longform' ? 'longform' : 'material';
      if (target === 'longform') {
        refreshIntelData();
        setBriefingTab('longform');
      } else {
        refreshMaterialData();
        setBriefingTab('material');
      }
      if (shouldScroll) {
        const preferReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 280, behavior: preferReducedMotion ? 'auto' : 'smooth' });
      }
    };
    try {
      const pending = sessionStorage.getItem('super_agent_open_briefing_tab');
      if (pending === 'longform' || pending === 'material') {
        sessionStorage.removeItem('super_agent_open_briefing_tab');
        openTarget(pending, true);
      }
    } catch {}
    const openMaterial = (e: Event) => {
      const detailTab = (e as CustomEvent<{ tab?: 'longform' | 'material' }>)?.detail?.tab;
      let storedTab: string | null = null;
      try {
        storedTab = sessionStorage.getItem('super_agent_open_briefing_tab');
        sessionStorage.removeItem('super_agent_open_briefing_tab');
      } catch {}
      openTarget(detailTab || storedTab || 'material', true);
    };
    window.addEventListener('open-uploaded-material', openMaterial);
    return () => window.removeEventListener('open-uploaded-material', openMaterial);
  }, [refreshIntelData, refreshMaterialData]);

  // 监听 extraction-success 事件，触发提纯完成后的即时 UI 更新（toast + 音效）
  useEffect(() => {
    const handleExtractionSuccess = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.source === 'material') {
        if (detail?.article) setMaterialArticle(detail.article);
        if (detail?.words) setMaterialWords(detail.words);
        if (detail?.phrases) setMaterialPhrases(detail.phrases);
        if (detail?.sentences) setMaterialSentences(detail.sentences);
        if (detail?.meanings && typeof detail.meanings === 'object') {
          const norm = normalizeMeaningsMap(detail.meanings);
          setMaterialMeanings(norm);
          learnSet('super_agent_material_meanings', JSON.stringify(norm));
        }
        setBriefingTab('material');
        return;
      }
      if (detail?.article) {
        setGeneratedArticle(detail.article);
        setBriefingTab('longform');
      }
      if (detail?.words) {
        setExtractedWords(detail.words);
      }
      if (detail?.phrases) {
        setExtractedPhrases(detail.phrases);
      }
      if (detail?.sentences) {
        setExtractedSentences(detail.sentences);
      }
      if (detail?.meanings && typeof detail.meanings === 'object') {
        const norm = normalizeMeaningsMap(detail.meanings);
        setExtractedMeanings(norm);
        learnSet('super_agent_last_generated_meanings', JSON.stringify(norm));
      }
      refreshIntelData();
    };

    window.addEventListener('extraction-success', handleExtractionSuccess);
    return () => window.removeEventListener('extraction-success', handleExtractionSuccess);
  }, []);

  const currentVoiceName = (() => {
    if (typeof selectedVoice !== 'string') return 'Libby';
    const match = selectedVoice.match(/en-[A-Z]{2}-([A-Za-z0-9]+)Neural/);
    return match ? match[1] : 'Libby';
  })();

  // 缓存今日提纯词汇的音标和释义详情
  const [vocabDetailsMap, setVocabDetailsMap] = useState<Record<string, any>>({});
  const vocabDetailsMapRef = useRef<Record<string, any>>({});
  useEffect(() => {
    vocabDetailsMapRef.current = vocabDetailsMap;
  }, [vocabDetailsMap]);
  const [vocabDetailsReady, setVocabDetailsReady] = useState(false);
  const [asyncMeanings, setAsyncMeanings] = useState<Record<string, GlossEntry>>({});
  const asyncMeaningsRef = useRef(asyncMeanings);
  useEffect(() => {
    asyncMeaningsRef.current = asyncMeanings;
  }, [asyncMeanings]);
  const [loadingGlossKeys, setLoadingGlossKeys] = useState<Record<string, boolean>>({});
  const [failedGlossKeys, setFailedGlossKeys] = useState<Record<string, boolean>>({});

  /** 使用 ref 跟踪 pending 翻译请求与失败冷却表（同步更新，避免重复请求风暴） */
  const pendingTranslationsRef = useRef<Set<string>>(new Set());
  const failedTranslationsRef = useRef<Map<string, number>>(new Map());
  const FAILED_TRANSLATION_COOLDOWN_MS = 60 * 1000;

  // 过滤明显的占位词和无效文本
  const getDisplayMeaning = (text?: string) => {
    const val = (text || '').trim();
    if (!val) return '';
    if (val.includes('目标词的中文简明翻译')) return '';
    if (val.includes('中文释义加载中')) return '';
    return val;
  };

  // 限制字典并行查询的辅助类，防止连接池耗尽
  class ConcurrencyLimiter {
    private activeCount = 0;
    private queue: (() => void)[] = [];
    constructor(private maxConcurrency: number) {}

    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (this.activeCount >= this.maxConcurrency) {
        await new Promise<void>((resolve) => this.queue.push(resolve));
      }
      this.activeCount++;
      try {
        return await fn();
      } finally {
        this.activeCount--;
        const next = this.queue.shift();
        if (next) next();
      }
    }
  }

  // 限制最大并行字典查询数为 2（共享单一并发池，避免阻塞首屏主接口请求）
  const translationLimiter = React.useMemo(() => new ConcurrencyLimiter(2), []);

  // 按需调用英汉双向译制翻译接口补齐释义（优先命中本地缓存，失败 60s 冷却）
  const fetchBilingualTranslation = useCallback(async (text: string) => {
    const keyStr = text.toLowerCase().trim();
    if (!keyStr || pendingTranslationsRef.current.has(keyStr) || asyncMeaningsRef.current[keyStr]) return;
    const failedAt = failedTranslationsRef.current.get(keyStr);
    if (failedAt && Date.now() - failedAt < FAILED_TRANSLATION_COOLDOWN_MS) return;

    const cached = peekDictionaryCache({ word: text, dictType: 'en_zh_bidirectional' });
    if (cached?.ok && cached.payload) {
      const payload = cached.payload as any;
      const mainTrans = payload.translation_main || payload.meaning_zh || payload.meaning || '';
      const phone = payload.phonetic || '';
      if (mainTrans) {
        setAsyncMeanings(prev => (prev[keyStr] ? prev : { ...prev, [keyStr]: { meaning: mainTrans, phonetic: phone } }));
        return;
      }
    }

    pendingTranslationsRef.current.add(keyStr);

    try {
      const res = await translationLimiter.run(() => queryDictionaryWithCache({
        word: text,
        dictType: 'en_zh_bidirectional', // 复用英汉双向译制类型
      }));

      if (res.ok && res.payload) {
        const payload = res.payload as any;
        const mainTrans = payload.translation_main || payload.meaning_zh || payload.meaning || '';
        const phone = payload.phonetic || '';

        if (mainTrans) {
          failedTranslationsRef.current.delete(keyStr);
          // 仅缓存到界面展示，不落生词本：入库只能由用户逐条点击分区按钮触发
          setAsyncMeanings(prev => ({
            ...prev,
            [keyStr]: { meaning: mainTrans, phonetic: phone }
          }));
        }
      } else {
        failedTranslationsRef.current.set(keyStr, Date.now());
      }
    } catch {
      failedTranslationsRef.current.set(keyStr, Date.now());
    } finally {
      pendingTranslationsRef.current.delete(keyStr);
    }
  }, [translationLimiter]);

  const loadVocabDetails = async () => {
    try {
      const extractedKeyList = Array.from(new Set([
        ...extractedWords.map(w => safeToStr(w).toLowerCase()).filter(Boolean),
        ...extractedPhrases.map(p => safeToStr(p).toLowerCase()).filter(Boolean),
        ...extractedSentences.map(s => safeToStr(s).toLowerCase()).filter(Boolean),
        ...materialWords.map(w => safeToStr(w).toLowerCase()).filter(Boolean),
        ...materialPhrases.map(p => safeToStr(p).toLowerCase()).filter(Boolean),
        ...materialSentences.map(s => safeToStr(s).toLowerCase()).filter(Boolean)
      ]));

      if (extractedKeyList.length === 0) {
        setVocabDetailsMap({});
        return;
      }

      // 分批批量点查生词库（每批最多 100 词，一次取回完整 payload 消除 N+1）
      const matchedEntries: any[] = [];
      for (let i = 0; i < extractedKeyList.length; i += 100) {
        const batch = extractedKeyList.slice(i, i + 100);
        const res = await lookupVocabWords(batch, { includePayload: true });
        if (Array.isArray(res)) {
          matchedEntries.push(...res);
        }
      }

      if (matchedEntries.length === 0) {
        setVocabDetailsMap({});
        return;
      }

      // 仅对旧后端返回的轻量条目（_light === true）兜底单条补全
      const detailedEntries = await Promise.all(
        matchedEntries.map(async (item) => {
          if (!item?.id) return item;
          if (item._light !== true && item.payload !== undefined) return item;
          try {
            return await getVocabItem(item.id);
          } catch {
            return item;
          }
        })
      );

      const detailsMap: Record<string, any> = {};
      detailedEntries.forEach((item) => {
        if (item?.word) {
          const key = item.word.toLowerCase().trim();
          let payload = item.payload;
          if (typeof payload === 'string') {
            try {
              payload = JSON.parse(payload);
            } catch {
              payload = {};
            }
          }
          detailsMap[key] = {
            phonetic: payload?.phonetic || '',
            meaning: payload?.meaning || '',
            definition_en: payload?.definition_en || '',
            business_note: payload?.business_note || '',
            category: (item.category === 'general' ? 'general' : 'business') as VocabCategory,
            matrixReady: isVocabMatrixReady(payload),
          };
        }
      });
      setVocabDetailsMap(detailsMap);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        console.error('Failed to load vocab details:', err);
      }
    } finally {
      setVocabDetailsReady(true);
    }
  };

  // 单条释义重试：优先走轻批译 batchGlossTerms，未命中再兜底 1 次 dict-query
  const handleRetryMeaning = useCallback(async (text: string) => {
    const cleanText = String(text || '').trim();
    const keyStr = cleanText.toLowerCase();
    if (!keyStr || pendingTranslationsRef.current.has(keyStr)) return;

    failedTranslationsRef.current.delete(keyStr);
    pendingTranslationsRef.current.add(keyStr);
    setFailedGlossKeys((prev) => {
      if (!prev[keyStr]) return prev;
      const next = { ...prev };
      delete next[keyStr];
      return next;
    });
    setLoadingGlossKeys((prev) => ({ ...prev, [keyStr]: true }));

    try {
      let resolved: GlossEntry | null = null;
      try {
        const glossMap = await batchGlossTerms([cleanText], { contextHint: theme });
        const hit = glossMap[keyStr];
        if (hit?.meaning) resolved = hit;
      } catch {
        // fallback below
      }

      if (!resolved) {
        const res = await translationLimiter.run(() => queryDictionaryWithCache({
          word: cleanText,
          dictType: 'en_zh_bidirectional',
        }));
        if (res.ok && res.payload) {
          const payload = res.payload as any;
          const mainTrans = getDisplayMeaning(payload.translation_main || payload.meaning_zh || payload.meaning || '');
          const phone = String(payload.phonetic || '').trim();
          if (mainTrans) {
            resolved = phone ? { meaning: mainTrans, phonetic: phone } : { meaning: mainTrans };
          }
        }
      }

      if (resolved?.meaning) {
        failedTranslationsRef.current.delete(keyStr);
        setAsyncMeanings((prev) => ({ ...prev, [keyStr]: resolved! }));
      } else {
        failedTranslationsRef.current.set(keyStr, Date.now());
        setFailedGlossKeys((prev) => ({ ...prev, [keyStr]: true }));
      }
    } catch {
      failedTranslationsRef.current.set(keyStr, Date.now());
      setFailedGlossKeys((prev) => ({ ...prev, [keyStr]: true }));
    } finally {
      pendingTranslationsRef.current.delete(keyStr);
      setLoadingGlossKeys((prev) => {
        if (!prev[keyStr]) return prev;
        const next = { ...prev };
        delete next[keyStr];
        return next;
      });
    }
  }, [theme, translationLimiter]);

  // 1. 当前页签优先批量补译 useEffect（零盲等、不打断进行中请求、失败显式可重试）
  useEffect(() => {
    if (!vocabDetailsReady || activeTab !== 'dashboard') return undefined;
    let active = true;

    const isMaterial = briefingTab === 'material';
    const activeItems = (isMaterial
      ? [
          ...materialWords.map((w) => safeToStr(w)),
          ...materialPhrases.map((p) => safeToStr(p)),
          ...materialSentences.map((s) => safeToStr(s)),
        ]
      : [
          ...extractedWords.map((w) => safeToStr(w)),
          ...extractedPhrases.map((p) => safeToStr(p)),
          ...extractedSentences.map((s) => safeToStr(s)),
        ]
    ).filter(Boolean);

    const activeSeedMeanings = isMaterial ? materialMeanings : extractedMeanings;
    const uniqueWords = [...new Set(activeItems)];
    const currentDetailsMap = vocabDetailsMapRef.current;

    // 第一步：同步批量回填 seedMeanings / L1-L2 词典缓存命中的条目（零请求）
    const cacheHits: Record<string, GlossEntry> = {};
    const toTranslate: string[] = [];
    for (const word of uniqueWords) {
      const key = word.toLowerCase().trim();
      if (!key) continue;
      if (
        getDisplayMeaning(currentDetailsMap[key]?.meaning)
        || getDisplayMeaning(asyncMeaningsRef.current[key]?.meaning)
        || getDisplayMeaning(activeSeedMeanings[key]?.meaning)
      ) {
        continue;
      }
      const cached = peekDictionaryCache({ word, dictType: 'en_zh_bidirectional' });
      if (cached?.ok && cached.payload) {
        const payload = cached.payload as any;
        const mainTrans = getDisplayMeaning(payload.translation_main || payload.meaning_zh || payload.meaning || '');
        const phone = String(payload.phonetic || '').trim();
        if (mainTrans) {
          cacheHits[key] = phone ? { meaning: mainTrans, phonetic: phone } : { meaning: mainTrans };
          continue;
        }
      }
      const failedAt = failedTranslationsRef.current.get(key);
      if (failedAt && Date.now() - failedAt < FAILED_TRANSLATION_COOLDOWN_MS) continue;
      if (!pendingTranslationsRef.current.has(key)) {
        toTranslate.push(word);
      }
    }

    if (Object.keys(cacheHits).length > 0) {
      setAsyncMeanings((prev) => ({ ...cacheHits, ...prev }));
    }

    if (toTranslate.length === 0) return undefined;

    // 第二步：直接分批（每批最多 15 条）调用轻量批量接口 POST /api/vocab/batch-gloss
    const BATCH_SIZE = 15;
    const chunks: string[][] = [];
    for (let i = 0; i < toTranslate.length; i += BATCH_SIZE) {
      chunks.push(toTranslate.slice(i, i + BATCH_SIZE));
    }

    const keysToStart = toTranslate.map((w) => w.toLowerCase().trim());
    keysToStart.forEach((k) => pendingTranslationsRef.current.add(k));
    setLoadingGlossKeys((prev) => {
      const next = { ...prev };
      keysToStart.forEach((k) => { next[k] = true; });
      return next;
    });
    setFailedGlossKeys((prev) => {
      const next = { ...prev };
      keysToStart.forEach((k) => { delete next[k]; });
      return next;
    });

    void (async () => {
      for (const chunk of chunks) {
        if (!active) break;
        const chunkKeys = chunk.map((w) => w.toLowerCase().trim());
        try {
          const glossMap = await batchGlossTerms(chunk, { contextHint: theme });
          if (!active) break;
          const resolvedHits: Record<string, GlossEntry> = {};
          const missedKeys: string[] = [];
          for (const k of chunkKeys) {
            const hit = glossMap[k];
            if (hit?.meaning) {
              failedTranslationsRef.current.delete(k);
              resolvedHits[k] = hit;
            } else {
              failedTranslationsRef.current.set(k, Date.now());
              missedKeys.push(k);
            }
          }
          if (Object.keys(resolvedHits).length > 0) {
            setAsyncMeanings((prev) => ({ ...prev, ...resolvedHits }));
          }
          if (missedKeys.length > 0) {
            setFailedGlossKeys((prev) => {
              const next = { ...prev };
              missedKeys.forEach((k) => { next[k] = true; });
              return next;
            });
          }
        } catch (err) {
          console.warn('Batch gloss failed:', err);
          if (!active) break;
          chunkKeys.forEach((k) => failedTranslationsRef.current.set(k, Date.now()));
          setFailedGlossKeys((prev) => {
            const next = { ...prev };
            chunkKeys.forEach((k) => { next[k] = true; });
            return next;
          });
        } finally {
          chunkKeys.forEach((k) => pendingTranslationsRef.current.delete(k));
          setLoadingGlossKeys((prev) => {
            const next = { ...prev };
            chunkKeys.forEach((k) => { delete next[k]; });
            return next;
          });
        }
      }
    })();

    return () => {
      active = false;
      keysToStart.forEach((k) => pendingTranslationsRef.current.delete(k));
    };
  }, [
    vocabDetailsReady,
    activeTab,
    briefingTab,
    extractedWords,
    extractedPhrases,
    extractedSentences,
    extractedMeanings,
    materialWords,
    materialPhrases,
    materialSentences,
    materialMeanings,
    theme,
  ]);

  // 2. 加载词汇详情与监听 vocab-updated 事件的 useEffect
  useEffect(() => {
    if (extractedWords.length > 0 || materialWords.length > 0) {
      loadVocabDetails();
    } else {
      setVocabDetailsReady(true);
    }
    const handleUpdate = () => {
      loadVocabDetails();
    };
    window.addEventListener('vocab-updated', handleUpdate);
    return () => window.removeEventListener('vocab-updated', handleUpdate);
  }, [extractedWords, extractedPhrases, extractedSentences, materialWords, materialPhrases, materialSentences]);

  // 逐条收录生词/短语/句式，收录即补齐词汇矩阵（带 3 秒竞速超时，超时解耦转后台任务中心）
  const handleAddWordToVocab = async (
    text: string,
    category: VocabCategory,
    isPhrase: boolean = false,
    isSentence: boolean = false,
    anchor: HTMLElement | null = null
  ) => {
    const cleanText = text.trim();
    if (!cleanText) return;
    const cleanKey = cleanText.toLowerCase().trim();

    const details = vocabDetailsMap[cleanKey];
    // 矩阵齐备时：同分区无需重复收录，跨分区仅迁移 category
    const isMigrate = !!details?.matrixReady;
    if (isMigrate && details.category === category) {
      showNotice('dashboard', `“${cleanText.slice(0, 20)}${cleanText.length > 20 ? '…' : ''}” 已在${VOCAB_ZONE_LABEL[category]}`, 'info');
      return;
    }

    const result = await collectVocab({
      text: cleanText,
      category,
      isPhrase,
      isSentence,
      migrateOnly: isMigrate,
      topic: theme,
      source: 'Material Upload',
      payload: { source: 'Material Upload', topic: theme },
      anchor,
    });

    if (result === 'collected') loadVocabDetails();
  };

  // 加载每日配额状态（延迟执行，避免初始请求过载）
  const loadQuotaStatus = async () => {
    try {
      const { getDailyQuotaStatus } = await import('../../../../services/difyAPI');
      const data = await getDailyQuotaStatus();
      setQuotaStatus(data.quota);
    } catch {
      // silently fail
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      loadQuotaStatus();
    }, 1500);
    return () => clearTimeout(timer);
  }, []);

  // 3. 自动拉取后端 SQLite 当日长文缓存（仅读缓存，未命中不自动 Dify）
  const lastAutoGeneratedKeyRef = useRef<string>('');

  useEffect(() => {
    let active = true;
    const fetchPersistedArticle = async () => {
      try {
        const { getDailyExtractedArticle } = await import('../../../../services/difyAPI');
        const durationStr = String(duration || '1');
        const res = await getDailyExtractedArticle(getAppUserId(), genre, cefrLevel, durationStr, theme);
        if (!active) return;

        if (res.found && res.data?.article) {
          setGeneratedArticle(res.data.article);
          setExtractedWords(res.data.words || []);
          setExtractedPhrases(res.data.phrases || []);
          setExtractedSentences(res.data.sentences || []);
          setIsArticleExpanded(false);
          setIntelSource('每日系统生成');
          setBriefingTab('longform');

          learnSet('super_agent_intel_source', '每日系统生成');
          learnSet('super_agent_last_generated_article', res.data.article);
          learnSet('super_agent_last_generated_words', JSON.stringify(res.data.words || []));
          learnSet('super_agent_last_generated_phrases', JSON.stringify(res.data.phrases || []));
          learnSet('super_agent_last_generated_sentences', JSON.stringify(res.data.sentences || []));
        } else {
          setGeneratedArticle('');
          setExtractedWords([]);
          setExtractedPhrases([]);
          setExtractedSentences([]);
          setIntelSource('每日系统生成');
          showNotice('dashboard', EMPTY_ARTICLE_NOTICE, 'info');
        }
      } catch (e) {
        if (active) {
          showNotice('dashboard', '读取今日长文失败，请稍后重试或重新生成', 'error');
        }
      }
    };

    fetchPersistedArticle();

    return () => {
      active = false;
    };
  }, [genre, cefrLevel, duration, theme, intelSource]);


  const handleAutoGenerate = async (e?: React.MouseEvent<HTMLButtonElement>) => {
    if (typeof autoGenerateLockRef !== 'undefined' && autoGenerateLockRef.current) return;
    if (typeof autoGenerateLockRef !== 'undefined') autoGenerateLockRef.current = true;
    const handoffAnchor = (e?.currentTarget as HTMLElement) || null;
    const clickedAt = Date.now();
    let taskId: string | undefined;
    let settled = false;
    const overlayTimer = setTimeout(() => {
      if (settled) return;
      setIsAutoGenerating(false);
      if (!taskId) {
        showNotice('dashboard', '请求仍在提交，可继续操作；受理后会自动加入任务中心', 'info');
      }
    }, 3000);
    setIsAutoGenerating(true);
    setIsBackgroundGenerating(false);
    playScan();
    showNotice('dashboard', '正在查找现成材料，或准备生成…', 'info');
    try {
      const {
        fetchExactArticleIfExists,
        startEnglishMasteryExtraction,
        waitEnglishMasteryExtraction,
        withDailyExtractTimeout,
        DAILY_EXTRACT_RACE_MS,
      } = await import('../../../../services/difyAPI');

      // 1. 先查：优先校验数据库中是否存在匹配当前多维度组合的已生成长文
      const exactRes = await fetchExactArticleIfExists({
        userId: getAppUserId(),
        genre,
        cefrLevel,
        duration,
        topic: theme
      });

      if (exactRes.found && exactRes.data) {
        settled = true;
        clearTimeout(overlayTimer);
        showNotice('dashboard', '已找到长文和词汇，直接加载，也可以重新生成', 'success');
        setBriefingTab('longform');
        setGeneratedArticle(exactRes.data.article);
        setIsArticleExpanded(false);
        setExtractedWords(exactRes.data.words || []);
        setExtractedPhrases(exactRes.data.phrases || []);
        setExtractedSentences(exactRes.data.sentences || []);
        const exactMeanings = normalizeMeaningsMap((exactRes.data as any).meanings);
        setExtractedMeanings(exactMeanings);
        learnSet('super_agent_last_generated_article', exactRes.data.article);
        learnSet('super_agent_last_generated_words', JSON.stringify(exactRes.data.words || []));
        learnSet('super_agent_last_generated_phrases', JSON.stringify(exactRes.data.phrases || []));
        learnSet('super_agent_last_generated_sentences', JSON.stringify(exactRes.data.sentences || []));
        learnSet('super_agent_last_generated_meanings', JSON.stringify(exactMeanings));
        playSuccess();
        setIsAutoGenerating(false);
        return;
      }

      // 未命中：用户主动点击后才生成（3 秒竞速，超时转入任务中心）
      showNotice('dashboard', '没有现成材料，开始生成…', 'info');

      const started = await startEnglishMasteryExtraction(theme, '', getAppUserId(), cefrLevel, genre, duration);

      if ((started as any).quotaExceeded) {
        showNotice(
          'dashboard',
          (started as any).message || '今天可收录的生词数量已满（不是生成失败）。请先点「重置今日」清空后再试',
          'error'
        );
        playError();
        setIsAutoGenerating(false);
        return;
      }

      const applyDisplayResult = (result: any) => {
        if (result.quota) {
          setQuotaStatus(result.quota);
        }
        if (result.article) {
          setGeneratedArticle(result.article);
          setIsArticleExpanded(false);
          learnSet('super_agent_last_generated_article', result.article);
        }
        if (result.words) {
          setExtractedWords(result.words);
          learnSet('super_agent_last_generated_words', JSON.stringify(result.words));
        }
        if (result.phrases) {
          setExtractedPhrases(result.phrases);
          learnSet('super_agent_last_generated_phrases', JSON.stringify(result.phrases));
        }
        if (result.sentences) {
          setExtractedSentences(result.sentences);
          learnSet('super_agent_last_generated_sentences', JSON.stringify(result.sentences));
        }
        if (result.meanings && typeof result.meanings === 'object') {
          const norm = normalizeMeaningsMap(result.meanings);
          setExtractedMeanings(norm);
          learnSet('super_agent_last_generated_meanings', JSON.stringify(norm));
        }

        const vocabSource = result.vocabSource as 'dify' | 'fallback' | 'empty' | undefined;
        const displayWordCount = (result.words || []).length;
        const displayPhraseCount = (result.phrases || []).length;
        const displaySentenceCount = (result.sentences || []).length;
        const hasDisplayVocab = displayWordCount + displayPhraseCount + displaySentenceCount > 0;

        playSuccess();
        setShowConfetti(true);

        if (vocabSource === 'empty' || !hasDisplayVocab) {
          showNotice('dashboard', '长文已生成，但未能从中整理出生词、短语或句型，请重试或换一批材料', 'error');
        } else {
          showNotice(
            'dashboard',
            `长文和生词已显示（${displayWordCount} 词 / ${displayPhraseCount} 短语 / ${displaySentenceCount} 句型），请逐条点「+ 政商务」或「+ 全场景」加入生词本`,
            'success'
          );
        }
      };

      // 无 taskId：同步结果（极少）——直接渲染
      if (!started.taskId) {
        settled = true;
        clearTimeout(overlayTimer);
        applyDisplayResult(started);
        setIsAutoGenerating(false);
        return;
      }

      taskId = started.taskId;
      const waitPromise = waitEnglishMasteryExtraction(started.taskId);
      const remainingMs = Math.max(0, DAILY_EXTRACT_RACE_MS - (Date.now() - clickedAt));
      const race = remainingMs === 0
        ? { isTimeout: true as const }
        : await withDailyExtractTimeout(waitPromise, remainingMs);
      if (race.isTimeout) {
        const genreLabel = ({
          meeting: '高管会议',
          email: '商务邮件',
          report: '行业研报',
          negotiation: '谈判拉扯',
          presentation: '路演汇报',
          reading: '沉浸阅读',
          news: '财经新闻',
        } as Record<string, string>)[genre] || genre;
        const generationConditions = {
          topic: String(theme),
          genre,
          genreLabel,
          cefrLevel,
          duration: String(duration),
        };
        addTask({
          id: started.taskId,
          type: 'daily_extract',
          name: `长文生成｜${genreLabel}｜${cefrLevel}｜${duration}分钟`,
          generationConditions,
          status: 'running',
          progress: 20,
          logs: ['超过 3 秒未完成，已转入后台继续生成；完成后可再次查询命中缓存'],
        });
        startPolling?.(started.taskId);
        const handoffMsg = '生成较久，已转入后台，稍后可在【任务中心】查看';
        notifyBackgroundHandoff({
          anchor: handoffAnchor,
          message: handoffMsg,
          tone: 'info',
        });
        // 有锚点时就近浮层已提示，避免再弹同文案角标
        if (!handoffAnchor) showNotice('dashboard', handoffMsg, 'info');
        setIsBackgroundGenerating(true);
        setIsAutoGenerating(false);
        // 超时后继续等待：完成后自动回填 Dashboard，避免结果被丢弃
        waitPromise
          .then((result) => {
            applyDisplayResult(result);
            setIsBackgroundGenerating(false);
          })
          .catch(() => {
            setIsBackgroundGenerating(false);
          });
        return;
      }

      if (!('result' in race)) {
        // 超时已在上面处理完，兜底 return
        return;
      }
      applyDisplayResult(race.result);
    } catch (e: any) {
      playError();
      console.error('生成今日长文失败:', e);
      showNotice('dashboard', '生成失败，请稍后重试', 'error');
    } finally {
      settled = true;
      clearTimeout(overlayTimer);
      setIsAutoGenerating(false);
      if (typeof autoGenerateLockRef !== 'undefined') autoGenerateLockRef.current = false;
    }
  };

  const handleClearTodayAndReGenerate = async () => {
    setIsClearingAndReGenerating(true);
    playScan();
    showNotice('dashboard', '正在清空今日收录额度，并删除当前长文与音频…', 'info');

    try {
      const { clearTodayQuotaAndData } = await import('../../../../services/difyAPI');
      
      // 调用后端：清空配额/生词 + 删除当前账号今日 主题/题材/难度/时长 下的长文与音频
      await clearTodayQuotaAndData(getAppUserId(), {
        topic: theme,
        theme,
        genre,
        cefrLevel,
        duration,
      });
      
      // 清空本地状态与 localStorage
      setGeneratedArticle('');
      setExtractedWords([]);
      setExtractedPhrases([]);
      setExtractedSentences([]);
      setExtractedMeanings({});
      setIsArticleExpanded(false);
      learnRemove('super_agent_last_generated_article');
      learnRemove('super_agent_last_generated_words');
      learnRemove('super_agent_last_generated_phrases');
      learnRemove('super_agent_last_generated_sentences');
      learnRemove('super_agent_last_generated_meanings');
      
      // 重新拉取最新的配额状态
      await loadQuotaStatus();
      
      showNotice('dashboard', '已清空，正在重新生成…', 'info');
      
      // 触发重新生成 (由于 handleAutoGenerate 内部调用了 setIsAutoGenerating，这里我们可以直接执行)
      // 为了确保 setIsClearingAndReGenerating 已经为 false, 我们在 handleAutoGenerate 之前或之后设为 false
      setIsClearingAndReGenerating(false);
      
      // 直接调用 handleAutoGenerate
      await handleAutoGenerate();
    } catch (e: any) {
      playError();
      console.error('清空后重新生成失败:', e);
      showNotice('dashboard', '清空后重新生成失败，请稍后重试', 'error');
      setIsClearingAndReGenerating(false);
    }
  };

  const emptyArticleNotice = noticeAnchor === 'dashboard' && inlineNotice?.tone === 'info'
    && inlineNotice.text === EMPTY_ARTICLE_NOTICE ? inlineNotice.text : undefined;

  return (
    <>
      <div className="space-y-3 animate-[fadeIn_0.3s_ease-out] relative">
      {showConfetti && <Confetti onComplete={() => setShowConfetti(false)} />}
      
      {/* 战术使用指南 SOP — 默认收起的细条 */}
      <div className="card-sop px-3 py-2 flex flex-col gap-2 shrink-0 shadow-sm">
        <button
          type="button"
          className="flex w-full items-center justify-between select-none text-left"
          onClick={() => setIsSopExpanded(!isSopExpanded)}
          aria-expanded={isSopExpanded}
        >
          <div className="flex items-center gap-2">
            <div className="bg-[var(--color-brand)] text-white p-1 rounded-md shadow-sm">
               <Target aria-hidden="true" className="w-3.5 h-3.5" />
            </div>
            <div className="text-left">
              <h5 className="eyebrow text-[var(--color-brand)]/80">使用说明</h5>
              <p className="text-[10px] text-[var(--color-ink-secondary)] font-medium">点击展开/收起模块使用说明</p>
            </div>
          </div>
          <span className="flex items-center gap-1 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10 px-2 py-0.5 rounded-md transition-colors text-xs font-bold" aria-hidden="true">
            {isSopExpanded ? '收起指南' : '展开指南'}
            {isSopExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </span>
        </button>

        <SOPGuide isSopExpanded={isSopExpanded} />
      </div>

      {/* 均分布局：上/中两行对开等高，词汇库通栏 */}
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-2 items-stretch">
          <div className="lg:col-span-7 bg-white rounded-xl p-2.5 border border-slate-100 shadow-[0_4px_14px_rgba(0,0,0,0.012)] flex flex-col h-full min-h-[11rem]">
            <StrategicRoadmap
              stage={stage}
              handleTrackChange={handleTrackChange}
              masteredThemes={masteredThemes}
              practicedThemes={practicedThemes}
              customThemesCount={customThemes?.length || 0}
              currentTheme={theme}
            />
          </div>

          <div className="lg:col-span-5 h-full min-h-[11rem] flex flex-col">
            <StayAnalysisPanel 
              masteryData={masteryData}
              impromptuPassed={impromptuPassed}
              stayStats={stayStats}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-2 items-stretch">
          <div className="lg:col-span-7 bg-white rounded-xl p-2.5 border border-slate-100 shadow-[0_4px_14px_rgba(0,0,0,0.012)] h-full min-h-[5.5rem] flex flex-col justify-center">
            <ThemeGateway 
              theme={theme}
              setTheme={setTheme}
              themeSwitchError={themeSwitchError}
              setThemeSwitchError={setThemeSwitchError}
              runMasteryGate={runMasteryGate}
              masteryData={masteryData}
              customThemes={customThemes || []}
              setCustomThemes={setCustomThemes}
              currentCustomTheme={currentCustomTheme}
              isDeletingTheme={isDeletingTheme}
              setIsDeletingTheme={setIsDeletingTheme}
              setIsCustomThemeModalOpen={setIsCustomThemeModalOpen}
              getThemeOptions={getThemeOptions}
              stage={stage}
              refreshCustomThemes={refreshCustomThemes}
              showNotice={showNotice}
              setThemeFocus={async (params) => {
                await setThemeFocus(params).catch(() => {});
              }}
            />
          </div>

          <div className="lg:col-span-5 h-full min-h-[5.5rem] flex flex-col">
            <DailyBriefingCard 
               quotaStatus={quotaStatus}
               generatedArticle={generatedArticle}
               extractedWordsCount={extractedWords.length}
               extractedPhrasesCount={extractedPhrases.length}
            />
          </div>
        </div>

        <ArsenalPanel
          genre={genre}
          setGenre={setGenre}
          cefrLevel={cefrLevel}
          setCefrLevel={setCefrLevel}
          duration={duration}
          setDuration={setDuration}
          isAutoGenerating={isAutoGenerating}
          isBackgroundGenerating={isBackgroundGenerating}
          handleAutoGenerate={handleAutoGenerate}
          emptyArticleNotice={emptyArticleNotice}
          isClearingAndReGenerating={isClearingAndReGenerating}
          handleClearTodayAndReGenerate={handleClearTodayAndReGenerate}
          showClearConfirm={showClearConfirm}
          setShowClearConfirm={setShowClearConfirm}
          quotaStatus={quotaStatus}
          compact={false}
        />
      </div>

        {inlineNotice && noticeAnchor === 'dashboard' && !emptyArticleNotice && (
          <div
            role="status"
            aria-live="polite"
            className={`absolute right-0 top-12 z-20 rounded-xl px-4 py-2 text-[11px] font-black tracking-widest uppercase shadow-lg border ${inlineNotice.tone === 'success' ? 'bg-emerald-500 text-white border-emerald-400' : inlineNotice.tone === 'error' ? 'bg-red-500 text-white border-red-400' : 'bg-blue-500 text-white border-blue-400'}`}
          >
            {inlineNotice.text}
          </div>
        )}

        <IntelBriefing 
          generatedArticle={generatedArticle}
          setGeneratedArticle={setGeneratedArticle}
          intelSource={intelSource}
          setIntelSource={setIntelSource}
          isAutoGenerating={isAutoGenerating}
          handleAutoGenerate={handleAutoGenerate}
          theme={theme}
          currentVoiceName={currentVoiceName}
          showResetConfirm={showResetConfirm}
          setShowResetConfirm={setShowResetConfirm}
          setExtractedWords={setExtractedWords}
          setExtractedPhrases={setExtractedPhrases}
          setExtractedSentences={setExtractedSentences}
          isArticleExpanded={isArticleExpanded}
          setIsArticleExpanded={setIsArticleExpanded}
          showNotice={showNotice}
          setIsImmersiveOpen={setIsImmersiveOpen}
          customText={customText}
          setCustomText={setCustomText}
          extractedWords={extractedWords}
          extractedPhrases={extractedPhrases}
          extractedSentences={extractedSentences}
          briefingTab={briefingTab}
          setBriefingTab={setBriefingTab}
          materialArticle={materialArticle}
          materialSource={materialSource}
          materialWords={materialWords}
          materialPhrases={materialPhrases}
          materialSentences={materialSentences}
          setMaterialArticle={setMaterialArticle}
          setMaterialWords={setMaterialWords}
          setMaterialPhrases={setMaterialPhrases}
          setMaterialSentences={setMaterialSentences}
          vocabDetailsMap={vocabDetailsMap}
          asyncMeanings={asyncMeanings}
          extractedMeanings={extractedMeanings}
          materialMeanings={materialMeanings}
          loadingGlossKeys={loadingGlossKeys}
          failedGlossKeys={failedGlossKeys}
          onRetryMeaning={handleRetryMeaning}
          handleAddWordToVocab={handleAddWordToVocab}
          fetchBilingualTranslation={fetchBilingualTranslation}
          getVocabCollectingZone={getVocabCollectingZone}
          getVocabQueuedZone={getVocabQueuedZone}
          onVocabBlockedWhileCollecting={(_text, activeZone) => {
            showNotice('dashboard', `正在收录至${VOCAB_ZONE_LABEL[activeZone]}，请稍候`, 'info');
          }}
        />

        <MaterialUploader 
          topicHint={theme} 
          onExtractionSuccess={(data) => {
            if (data) {
              const sentences = (data as any).sentences || [];
              setMaterialArticle(data.article || '');
              setMaterialWords(data.words || []);
              setMaterialPhrases(data.phrases || []);
              setMaterialSentences(sentences);
              const matMeanings = normalizeMeaningsMap(data.meanings);
              setMaterialMeanings(matMeanings);
              setMaterialSource('上传材料');
              setBriefingTab('material');
              learnSet('super_agent_material_article', data.article || '');
              learnSet('super_agent_material_words', JSON.stringify(data.words || []));
              learnSet('super_agent_material_phrases', JSON.stringify(data.phrases || []));
              learnSet('super_agent_material_sentences', JSON.stringify(sentences));
              learnSet('super_agent_material_meanings', JSON.stringify(matMeanings));
              learnSet('super_agent_material_source', '上传材料');

              showNotice('dashboard', '整理完成！请到「上传材料」标签查看生词、短语和句型，再逐条点「+ 政商务」或「+ 全场景」', 'success');
              playSuccess();
              
              const preferReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
              window.scrollTo({ top: 300, behavior: preferReducedMotion ? 'auto' : 'smooth' });
            } else {
              setActiveTab('vocab');
            }
          }} 
        />
      </div>

      {/* 沉浸式阅读空间 Fullscreen Modal（已抽离） */}
      <ImmersiveReader 
        isOpen={isImmersiveOpen}
        onClose={() => setIsImmersiveOpen(false)}
        generatedArticle={briefingTab === 'material' ? materialArticle : generatedArticle}
        theme={theme}
        cefrLevel={cefrLevel}
        genre={genre}
        currentVoiceName={currentVoiceName}
        immersiveTheme={immersiveTheme}
        setImmersiveTheme={setImmersiveTheme}
        immersiveFontSize={immersiveFontSize}
        setImmersiveFontSize={setImmersiveFontSize}
        selectedWord={selectedWord}
        setSelectedWord={setSelectedWord}
        isAddingSelected={isAddingSelected}
        setIsAddingSelected={setIsAddingSelected}
        showNotice={showNotice}
      />

      {/* 自定义主题弹窗 - 必须在动画容器和条件渲染外部 */}
      <CustomThemeModal
        isOpen={isCustomThemeModalOpen}
        onClose={() => setIsCustomThemeModalOpen(false)}
        onSuccess={async (newThemeName) => {
          await refreshCustomThemes();
          setTheme(newThemeName);
          await setThemeFocus({ theme: newThemeName }).catch(() => {});
        }}
      />

      {isAutoGenerating && (
        <div
          role="status"
          aria-live="polite"
          aria-busy="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm overscroll-contain animate-[fadeIn_0.2s_ease-out]"
        >
          <div className="bg-white rounded-2xl p-6 max-w-md w-full mx-4 shadow-2xl border border-slate-100 text-center space-y-4">
            <div className="w-14 h-14 rounded-full bg-[var(--color-brand)]/10 text-[var(--color-brand)] flex items-center justify-center mx-auto">
              <Loader2 className="w-7 h-7 animate-spin" />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 tracking-tight">
                正在为您生成【{
                  {
                    meeting: '高管会议',
                    email: '商务邮件',
                    report: '行业研报',
                    negotiation: '谈判拉扯',
                    presentation: '路演汇报',
                    reading: '沉浸阅读',
                    news: '财经新闻'
                  }[genre] || genre
                } / {cefrLevel} / {duration}分钟】商业长文
              </h3>
              <p className="text-xs text-slate-500 mt-1 font-medium">
                正在生成…（超过 3 秒将自动转入后台）
              </p>
            </div>
            <div className="w-full bg-slate-100 h-1.5 rounded-full overflow-hidden">
              <div className="bg-[var(--color-brand)] h-full w-2/3 animate-pulse" />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
