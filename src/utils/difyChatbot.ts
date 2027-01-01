import {
  getAppUserId,
  getUserWeaknessProfile,
  getInjectedUserCurrentProfile,
  sanitizeProfileContent,
  getCurrentFormattedTime,
} from './profileHelper';
import { getNextWeekPushPlan } from './reviewHelper';

const DIFY_EMBED_TOKEN =
  import.meta.env.VITE_DIFY_CHATBOT_TOKEN || 'mQbTGLymwhozvfHr';
const DIFY_EMBED_BASE_URL =
  import.meta.env.VITE_DIFY_CHATBOT_BASE_URL || 'https://dify.234124123.xyz';
const EMBED_MEMORY_PACK_QUERY = 'memory';
const EMBED_MEMORY_PACK_MAX_LEN = 4000;
const EMBED_IFRAME_URL_MAX_LEN = 8192;

const DIFY_EMBED_CONVERSATION_PREFIX = 'dify_embed_conversation_';
const DIFY_EMBED_SID_KEY = 'dify_embed_session_id';
const DIFY_EMBED_MIGRATED = 'dify_embed_isolated_session_v1';
const DIFY_EMBED_PAGE_TOKEN_KEY = 'dify_embed_page_token';
const MEMORY_PACK_CACHE_MS = 300_000; // 5 min
/** embedCompact / 紧急截断时尽量保留前缀（职业路径 + L3 在串首） */
const EMBED_PROFILE_MAX_LEN = 900;

let cachedMemoryPack: { userId: string; text: string; at: number } | null = null;
let memoryPackInflight: Promise<string> | null = null;
let memoryPackInflightUser = '';
let cachedIframeUrl: { key: string; url: string; at: number } | null = null;
let iframeUrlInflight: Promise<string> | null = null;
const IFRAME_URL_CACHE_MS = 300_000; // 5 min

export function invalidateMemoryPackCache(): void {
  assistantPrepareGeneration++;
  assistantPrepareInflight = null;
  cachedMemoryPack = null;
  cachedIframeUrl = null;
  iframeUrlInflight = null;
}

export function rotateEmbedSessionOnPageLoad(): void {
  ensureDifyEmbedScope();
  const pageToken = String(performance.timeOrigin);
  const prev = sessionStorage.getItem(DIFY_EMBED_PAGE_TOKEN_KEY);
  if (prev !== pageToken) {
    sessionStorage.setItem(DIFY_EMBED_PAGE_TOKEN_KEY, pageToken);
    getOrCreateEmbedSessionId(true);
  }
}

export function rotateEmbedSessionOnRouteChange(): void {
  ensureDifyEmbedScope();
  getOrCreateEmbedSessionId(true);
  invalidateMemoryPackCache();
}

export function prefetchEmbedMemoryPack(): void {
  void fetchEmbedMemoryPackCached();
}

export function ensureDifyEmbedScope(): void {
  if (localStorage.getItem(DIFY_EMBED_MIGRATED) === '1') return;
  clearAllEmbedConversationCache();
  localStorage.removeItem('dify_embed_plain_user_migrated_v1');
  localStorage.removeItem('dify_embed_scope_id');
  localStorage.removeItem('dify_embed_scope_migrated_v4');
  sessionStorage.removeItem(DIFY_EMBED_SID_KEY);
  localStorage.setItem(DIFY_EMBED_MIGRATED, '1');
}

function clearAllEmbedConversationCache(): void {
  const prefix = DIFY_EMBED_CONVERSATION_PREFIX;
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) localStorage.removeItem(key);
  }
}

export function getAppAccountUserId(): string {
  return getAppUserId();
}

function getOrCreateEmbedSessionId(forceNew = false): string {
  if (forceNew) sessionStorage.removeItem(DIFY_EMBED_SID_KEY);
  let sid = sessionStorage.getItem(DIFY_EMBED_SID_KEY);
  if (!sid) {
    sid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(DIFY_EMBED_SID_KEY, sid);
  }
  return sid;
}

export function getDifyChatbotUserId(_forceNewEmbedSession = false): string {
  return getAppUserId();
}

export const DIFY_EMBED_USER_SCOPE = '@embed3';

export function getDifyEmbedUserId(accountUserId = getAppUserId()): string {
  const accountId = String(accountUserId || '').trim() || 'default-user';
  return `${accountId}${DIFY_EMBED_USER_SCOPE}`;
}

const DIFY_EMBED_INPUT_OVERRIDES_KEY = 'dify_embed_input_overrides';

export type DifyEmbedInputOverrides = {
  app_user_id?: string;
  memory_pack?: string;
};

export function getDifyEmbedInputOverrides(): DifyEmbedInputOverrides {
  try {
    const raw = localStorage.getItem(DIFY_EMBED_INPUT_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as DifyEmbedInputOverrides & { ownerUserId?: string };
    if (parsed?.ownerUserId !== getAppUserId()) return {};
    const memoryPack = String(parsed?.memory_pack || '').trim();
    return {
      ...(memoryPack ? { memory_pack: memoryPack } : {}),
    };
  } catch {
    return {};
  }
}

export function setDifyEmbedInputOverrides(overrides: DifyEmbedInputOverrides): void {
  const memoryPack = String(overrides.memory_pack || '').trim();
  if (!memoryPack) {
    localStorage.removeItem(DIFY_EMBED_INPUT_OVERRIDES_KEY);
  } else {
    localStorage.setItem(
      DIFY_EMBED_INPUT_OVERRIDES_KEY,
      JSON.stringify({
        ownerUserId: getAppUserId(),
        memory_pack: memoryPack,
      }),
    );
  }
  sessionStorage.removeItem(DIFY_IFRAME_URL_CACHE_KEY);
  invalidateMemoryPackCache();
  window.dispatchEvent(new CustomEvent('dify-embed-settings-changed'));
}

export async function buildMinimalIframeUrl(
  userId: string,
  conversationId?: string | null,
  sessionUserId?: string | null,
): Promise<string> {
  const base = DIFY_EMBED_BASE_URL.replace(/\/$/, '');
  const overrides = getDifyEmbedInputOverrides();
  const accountId = getAppUserId();
  const embedUserId = String(sessionUserId || accountId).trim() || accountId;
  const params = new URLSearchParams();
  params.set('sys.user_id', await compressAndEncodeBase64(embedUserId));
  params.set('app_user_id', await compressAndEncodeBase64(accountId));
  const memoryPack = overrides.memory_pack || getUserWeaknessProfile();
  params.set('memory_pack', await compressAndEncodeBase64(memoryPack));
  const convId = String(conversationId || '').trim();
  if (convId) params.set('sys.conversation_id', await compressAndEncodeBase64(convId));
  return `${base}/chatbot/${DIFY_EMBED_TOKEN}?${params.toString()}`;
}

export function resetDifyChatbotSession(): void {
  clearAllEmbedConversationCache();
  getOrCreateEmbedSessionId(true);
  invalidateMemoryPackCache();
  window.dispatchEvent(new CustomEvent('dify-assistant-open', { detail: { forceNew: true } }));
  void prepareDifyAssistantIframe(true).finally(() => refreshDifyChatbotContext());
}

export interface DifyChatbotConfig {
  token: string;
  baseUrl: string;
  inputs: Record<string, string | number>;
  systemVariables: { user_id: string; conversation_id?: string };
  userVariables: Record<string, string>;
  systemMessage?: string;
  openingStatement?: string;
  speechToText?: boolean;
}

let embedLoaded = false;

async function compressAndEncodeBase64(input: string): Promise<string> {
  const uint8Array = new TextEncoder().encode(input);
  const compressedStream = new Response(
    new Blob([uint8Array]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();
  const compressedUint8Array = new Uint8Array(await compressedStream);
  let binary = '';
  for (const byte of compressedUint8Array) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function encodeConfigToChatbotUrl(config: DifyChatbotConfig): Promise<string> {
  const params = new URLSearchParams();

  await Promise.all(
    Object.entries(config.inputs).map(async ([key, value]) => {
      const valStr = String(value);
      if (key === 'app_user_id' || key.startsWith('_system_') || valStr.length < 60) {
        params.set(key, valStr);
      } else {
        params.set(key, await compressAndEncodeBase64(valStr));
      }
    }),
  );

  await Promise.all(
    Object.entries(config.systemVariables)
      .filter(([, value]) => value !== undefined && String(value).trim() !== '')
      .map(async ([key, value]) => {
        const valStr = String(value);
        params.set(`sys.${key}`, await compressAndEncodeBase64(valStr));
      }),
  );

  await Promise.all(
    Object.entries(config.userVariables).map(async ([key, value]) => {
      const valStr = String(value);
      if (valStr.length < 60) {
        params.set(`user.${key}`, valStr);
      } else {
        params.set(`user.${key}`, await compressAndEncodeBase64(valStr));
      }
    }),
  );

  return `${config.baseUrl}/chatbot/${config.token}?${params.toString()}&_refresh=${Date.now()}`;
}

function cloneDifyChatbotConfig(config: DifyChatbotConfig): DifyChatbotConfig {
  return {
    ...config,
    inputs: { ...config.inputs },
    systemVariables: { ...config.systemVariables },
    userVariables: { ...config.userVariables },
  };
}

async function fitConfigToEmbedUrl(config: DifyChatbotConfig): Promise<{ config: DifyChatbotConfig; url: string }> {
  let working = cloneDifyChatbotConfig(config);
  let url = await encodeConfigToChatbotUrl(working);
  if (url.length <= EMBED_IFRAME_URL_MAX_LEN) {
    return { config: working, url };
  }

  // B1: 先砍 focus / memory_pack，再截 profile（前缀保留职业+L3），最后才删画像
  const shrinkSteps: Array<(inputs: Record<string, string | number>) => void> = [
    (inputs) => { delete inputs.training_rebalance_focus; },
    (inputs) => {
      const pack = String(inputs.memory_pack || '').trim();
      if (!pack) return;
      const firstBlock = pack.split('\n\n').slice(0, 2).join('\n\n');
      inputs.memory_pack = firstBlock.slice(0, 700);
    },
    (inputs) => {
      const pack = String(inputs.memory_pack || '').trim();
      inputs.memory_pack = pack.split('\n')[0]?.slice(0, 400) || pack.slice(0, 400);
    },
    (inputs) => { delete inputs.memory_pack; },
    (inputs) => {
      const profile = String(inputs.user_current_profile || '');
      inputs.user_current_profile = profile.slice(0, 600);
    },
    (inputs) => {
      inputs.user_current_profile = String(inputs.user_current_profile || '').slice(0, 280);
    },
    (inputs) => {
      inputs.user_current_profile = String(inputs.user_current_profile || '').slice(0, 120);
    },
    (inputs) => { delete inputs.user_current_profile; },
  ];

  for (const step of shrinkSteps) {
    step(working.inputs);
    url = await encodeConfigToChatbotUrl(working);
    if (url.length <= EMBED_IFRAME_URL_MAX_LEN) {
      console.warn('[difyChatbot] iframe URL shrunk to fit limit (profile kept if possible).');
      return { config: working, url };
    }
  }

  console.warn('[difyChatbot] iframe URL still exceeds limit after shrink; load may fail.');
  return { config: working, url };
}

async function buildFullConfig(userId: string): Promise<DifyChatbotConfig> {
  const memoryPack = await fetchEmbedMemoryPackCached(userId);
  return buildDifyChatbotConfig({ userId, memoryPack: memoryPack || undefined });
}

async function buildIframeUrlWithFallback(userId: string, forceNew: boolean): Promise<string> {
  try {
    // ponytail: forceNew only rotates embed session ID, memory pack cache stays warm
    // to avoid re-fetching /api/user/memory/pack-for-llm on every panel open.
    // Memory pack invalidation is still triggered by resetDifyChatbotSession().
    const config = await buildFullConfig(userId);
    const fitted = await fitConfigToEmbedUrl(config);
    // ponytail: fitConfigToEmbedUrl 即使走完所有 shrink 步骤仍可能超长（gzip+base64 膨胀），必须兜底
    if (fitted.url.length > EMBED_IFRAME_URL_MAX_LEN) {
      console.warn('[difyChatbot] URL still', fitted.url.length, 'after shrink, fallback to minimal');
      return await buildMinimalIframeUrl(userId);
    }
    return fitted.url;
  } catch (e) {
    console.warn('[difyChatbot] build full config failed, fallback to minimal:', e);
    return await buildMinimalIframeUrl(userId);
  }
}

export function buildDifyChatbotConfig(options?: {
  userId?: string;
  conversationId?: string;
  embedCompact?: boolean;
  memoryPack?: string;
}): DifyChatbotConfig {
  const accountUserId = getAppAccountUserId();
  const systemVariables: { user_id: string; conversation_id?: string } = {
    user_id: options?.userId ?? getDifyChatbotUserId(),
  };
  const convId = String(options?.conversationId ?? '').trim();
  if (convId) {
    systemVariables.conversation_id = convId;
  }

  const pushPlan = getNextWeekPushPlan();
  const rebalanceFocus = pushPlan?.generalFocus?.join('、')
    || pushPlan?.oralSandbox?.focus
    || '';
  let profileWithGraph = sanitizeProfileContent(getInjectedUserCurrentProfile());
  if (options?.embedCompact && profileWithGraph.length > EMBED_PROFILE_MAX_LEN) {
    profileWithGraph = profileWithGraph.slice(0, EMBED_PROFILE_MAX_LEN);
  }

  const inputs: Record<string, string | number> = {
    app_user_id: accountUserId,
    user_current_profile: profileWithGraph,
    _system_time: getCurrentFormattedTime(),
    _system_timestamp_ms: Date.now(),
    ...(rebalanceFocus && !options?.embedCompact ? { training_rebalance_focus: rebalanceFocus } : {}),
  };

  if (options?.memoryPack) {
    inputs.memory_pack = options.memoryPack;
  }

  return {
    token: DIFY_EMBED_TOKEN,
    baseUrl: DIFY_EMBED_BASE_URL.replace(/\/$/, ''),
    inputs,
    systemVariables,
    userVariables: {},
    systemMessage: "",
    openingStatement: "",
    speechToText: false,
  };
}

export async function applyDifyChatbotConfigAsync(options?: {
  userId?: string;
  conversationId?: string;
  skipMemoryPack?: boolean;
}): Promise<DifyChatbotConfig> {
  const config = buildDifyChatbotConfig({
    userId: options?.userId,
    conversationId: options?.conversationId,
  });
  window.difyChatbotConfig = config;
  return config;
}

export async function buildDifyChatbotIframeUrl(options?: {
  userId?: string;
  forceNew?: boolean;
}): Promise<string> {
  const userId = options?.userId ?? getDifyChatbotUserId(options?.forceNew);
  return buildIframeUrlWithFallback(userId, options?.forceNew ?? false);
}

const DIFY_IFRAME_URL_CACHE_KEY = 'dify_embed_iframe_url_v2';
const DIFY_IFRAME_URL_LEGACY_KEYS = ['dify_embed_iframe_url_v1'];
const DIFY_IFRAME_URL_CACHE_MS = 30 * 60 * 1000;

function clearLegacyDifyIframeUrlCache(): void {
  try {
    for (const key of DIFY_IFRAME_URL_LEGACY_KEYS) sessionStorage.removeItem(key);
  } catch {
    // 缓存不可用不影响 iframe 打开。
  }
}

function isCurrentDifyIframeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const base = new URL(DIFY_EMBED_BASE_URL);
    return parsed.origin === base.origin
      && parsed.pathname === `/chatbot/${DIFY_EMBED_TOKEN}`;
  } catch {
    return false;
  }
}

export function readCachedDifyIframeUrl(userId = getDifyChatbotUserId()): string {
  try {
    clearLegacyDifyIframeUrlCache();
    const raw = sessionStorage.getItem(DIFY_IFRAME_URL_CACHE_KEY);
    if (!raw) return '';
    const parsed = JSON.parse(raw) as { userId?: string; url?: string; at?: number };
    if (String(parsed.userId || '') !== String(userId || '')) return '';
    const cachedAt = Number(parsed.at || 0);
    if (!Number.isFinite(cachedAt) || cachedAt > Date.now() || Date.now() - cachedAt > DIFY_IFRAME_URL_CACHE_MS) return '';
    const url = String(parsed.url || '').trim();
    return isCurrentDifyIframeUrl(url) ? url : '';
  } catch {
    return '';
  }
}

function writeCachedDifyIframeUrl(userId: string, url: string): void {
  const trimmed = String(url || '').trim();
  if (!trimmed || !isCurrentDifyIframeUrl(trimmed)) return;
  try {
    clearLegacyDifyIframeUrlCache();
    sessionStorage.setItem(
      DIFY_IFRAME_URL_CACHE_KEY,
      JSON.stringify({ userId, url: trimmed, at: Date.now() }),
    );
  } catch {
    // 缓存不可用不影响 iframe 打开。
  }
}

let assistantPrepareGeneration = 0;
let assistantPrepareInflight: { key: string; promise: Promise<string> } | null = null;

export async function prepareDifyAssistantIframe(forceNew = false): Promise<string> {
  const userId = getDifyChatbotUserId();
  if (forceNew) {
    assistantPrepareGeneration++;
    assistantPrepareInflight = null;
    sessionStorage.removeItem(DIFY_IFRAME_URL_CACHE_KEY);
    return buildMinimalIframeUrl(userId, null, userId);
  }

  const key = JSON.stringify([userId, getDifyEmbedInputOverrides().memory_pack || getUserWeaknessProfile()]);
  if (assistantPrepareInflight?.key === key) return assistantPrepareInflight.promise;
  const generation = ++assistantPrepareGeneration;
  const cached = readCachedDifyIframeUrl(userId);
  const fetchFresh = async (): Promise<string> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const response = await fetch(`/api/dify/embed-session?userId=${encodeURIComponent(userId)}`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        return cached || await buildMinimalIframeUrl(userId, null, userId);
      }
      const data = await response.json().catch(() => ({}));
      const url = await buildMinimalIframeUrl(
        userId,
        data?.conversationId,
        data?.sessionUserId || userId,
      );
      if (generation === assistantPrepareGeneration && userId === getDifyChatbotUserId()) {
        writeCachedDifyIframeUrl(userId, url);
      }
      return url;
    } catch {
      return cached || await buildMinimalIframeUrl(userId, null, userId);
    } finally {
      clearTimeout(timer);
    }
  };

  // 缓存仅用于网络失败兜底；刷新必须等待最新会话，不能后台查完却不更新 iframe。
  const promise = fetchFresh().finally(() => {
    if (assistantPrepareInflight?.promise === promise) assistantPrepareInflight = null;
  });
  assistantPrepareInflight = { key, promise };
  return promise;
}

export function applyDifyChatbotConfig(): DifyChatbotConfig {
  const config = buildDifyChatbotConfig();
  window.difyChatbotConfig = config;
  return config;
}

export function refreshDifyChatbotContext(): void {
  invalidateMemoryPackCache();
  const pushPlan = getNextWeekPushPlan();
  if (pushPlan?.generalFocus?.length) {
    localStorage.setItem('superme_dify_context_update', JSON.stringify({
      type: 'training_rebalance',
      focus: pushPlan.generalFocus,
      timestamp: Date.now(),
    }));
  }
  if (embedLoaded || document.getElementById(DIFY_EMBED_TOKEN)) {
    unloadDifyChatbotEmbed();
    loadDifyChatbotEmbed();
    return;
  }
  void applyDifyChatbotConfigAsync();
}

export function unloadDifyChatbotEmbed(): void {
  document.getElementById('dify-chatbot-bubble-button')?.remove();
  document.getElementById('dify-chatbot-bubble-window')?.remove();
  document.getElementById(DIFY_EMBED_TOKEN)?.remove();
  delete window.difyChatbot;
  embedLoaded = false;
}

export function loadDifyChatbotEmbed(): void {
  void loadDifyChatbotEmbedAsync();
}

async function loadDifyChatbotEmbedAsync(): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  ensureDifyEmbedScope();
  await applyDifyChatbotConfigAsync();

  if (embedLoaded || document.getElementById(DIFY_EMBED_TOKEN)) {
    embedLoaded = true;
    return;
  }

  const script = document.createElement('script');
  script.src = `${DIFY_EMBED_BASE_URL.replace(/\/$/, '')}/embed.min.js`;
  script.id = DIFY_EMBED_TOKEN;
  script.defer = true;
  document.body.appendChild(script);
  embedLoaded = true;
}

export function reloadDifyChatbotEmbed(): void {
  unloadDifyChatbotEmbed();
  loadDifyChatbotEmbed();
}

export async function fetchEmbedMemoryPackCached(userId?: string): Promise<string> {
  const uid = userId ?? getDifyChatbotUserId();
  const now = Date.now();
  if (cachedMemoryPack && cachedMemoryPack.userId === uid && now - cachedMemoryPack.at < MEMORY_PACK_CACHE_MS) {
    return cachedMemoryPack.text;
  }
  if (memoryPackInflight && memoryPackInflightUser === uid) {
    return memoryPackInflight;
  }

  memoryPackInflightUser = uid;
  memoryPackInflight = (async () => {
    try {
      const params = new URLSearchParams({
        userId: uid,
        query: EMBED_MEMORY_PACK_QUERY,
        format: 'json',
      });
      const res = await fetch(`/api/user/memory/pack-for-llm?${params.toString()}`);
      if (!res.ok) return '';
      const json = await res.json();
      const text = String(json?.data?.text || '').trim();
      if (!text) return '';
      const clipped = text.length > EMBED_MEMORY_PACK_MAX_LEN
        ? text.slice(0, EMBED_MEMORY_PACK_MAX_LEN)
        : text;
      cachedMemoryPack = { userId: uid, text: clipped, at: Date.now() };
      return clipped;
    } catch (e) {
      console.warn('[difyChatbot] fetch memory_pack failed:', e);
      return '';
    }
  })();

  try {
    return await memoryPackInflight;
  } finally {
    memoryPackInflight = null;
    memoryPackInflightUser = '';
  }
}

declare global {
  interface Window {
    difyChatbotConfig?: DifyChatbotConfig;
    difyChatbot?: {
      open?: () => void;
      close?: () => void;
    };
  }
}