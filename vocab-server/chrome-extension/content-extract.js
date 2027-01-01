(() => {
  'use strict';

  function decodeHtmlEntities(str) {
    return String(str || '')
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      })
      .replace(/&#(\d+);/g, (_m, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      })
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#39;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&');
  }

  function dedupeConsecutiveLines(lines) {
    const out = [];
    for (const raw of lines) {
      const line = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!line) continue;
      if (out.length === 0 || out[out.length - 1] !== line) {
        out.push(line);
      }
    }
    return out.join('\n').trim();
  }

  function extractBalancedJsonObject(text, marker) {
    const src = String(text || '');
    const m = String(marker || '');
    if (!src || !m) return null;
    const markerIdx = src.indexOf(m);
    if (markerIdx === -1) return null;
    const start = src.indexOf('{', markerIdx + m.length);
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < src.length; i += 1) {
      const ch = src[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(src.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  function parseYoutubeTimedText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return '';
    if (text.startsWith('{')) {
      try {
        const json = JSON.parse(text);
        const events = Array.isArray(json.events) ? json.events : [];
        const lines = [];
        for (const ev of events) {
          if (!ev || !Array.isArray(ev.segs)) continue;
          const line = ev.segs.map((s) => String((s && s.utf8) || '')).join('');
          lines.push(decodeHtmlEntities(line));
        }
        return dedupeConsecutiveLines(lines);
      } catch {
        return '';
      }
    }
    const lines = [];
    const re = /<text[^>]*>([\s\S]*?)<\/text>/gi;
    let match = re.exec(text);
    while (match) {
      const cleaned = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ''));
      lines.push(cleaned);
      match = re.exec(text);
    }
    return dedupeConsecutiveLines(lines);
  }

  function parseBilibiliSubtitleJson(raw) {
    let data = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      try {
        data = JSON.parse(trimmed);
      } catch {
        return '';
      }
    }
    const body = data && Array.isArray(data.body) ? data.body : [];
    if (body.length === 0) return '';
    const lines = body.map((item) => decodeHtmlEntities(item && item.content ? item.content : ''));
    return dedupeConsecutiveLines(lines);
  }

  function normalizeTrackUrl(rawUrl) {
    const u = String(rawUrl || '').trim();
    if (!u) return '';
    if (u.startsWith('//')) return `https:${u}`;
    return u;
  }

  function rankCaptionTracks(tracks) {
    const input = Array.isArray(tracks) ? tracks : [];
    const normalized = input
      .map((t, idx) => {
        if (!t) return null;
        const baseUrl = normalizeTrackUrl(t.baseUrl || t.subtitle_url || '');
        if (!baseUrl) return null;
        const languageCode = String(t.languageCode || t.lan || '').trim();
        const isAuto = Boolean(
          t.isAuto !== undefined
            ? t.isAuto
            : (t.kind === 'asr' || /^ai-/i.test(languageCode)),
        );
        const rawLabel = (t.name && t.name.simpleText)
          || t.label
          || t.lan_doc
          || languageCode
          || `字幕 ${idx + 1}`;
        const label = isAuto && !/自动|auto/i.test(String(rawLabel))
          ? `${rawLabel}（自动生成）`
          : String(rawLabel);
        const source = t.source || (t.subtitle_url || t.lan ? 'bilibili_caption' : 'youtube_caption');
        return {
          id: String(t.id || t.vssId || `${languageCode || 'sub'}_${idx}`),
          label,
          languageCode,
          isAuto,
          baseUrl,
          source,
          videoId: String(t.videoId || ''),
        };
      })
      .filter(Boolean);

    function score(track) {
      const lang = track.languageCode.toLowerCase();
      const isEn = /^en\b|^ai-en\b/.test(lang);
      const isZh = /^zh\b|^ai-zh\b/.test(lang);
      if (isEn && !track.isAuto) return 0;
      if (isEn && track.isAuto) return 1;
      if (isZh && !track.isAuto) return 2;
      if (isZh && track.isAuto) return 3;
      return 4;
    }

    return normalized.sort((a, b) => score(a) - score(b));
  }

  function detectVideoPlatform(urlString) {
    let parsed;
    try {
      parsed = new URL(String(urlString || ''));
    } catch {
      return { platform: 'unsupported', sourceUrl: String(urlString || '') };
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const videoId = parsed.pathname.replace(/^\//, '').split('/')[0] || '';
      if (videoId) return { platform: 'youtube', videoId, sourceUrl: parsed.toString() };
    }
    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
      const v = parsed.searchParams.get('v');
      if (v) return { platform: 'youtube', videoId: v, sourceUrl: parsed.toString() };
      const m = parsed.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/);
      if (m && m[1]) return { platform: 'youtube', videoId: m[1], sourceUrl: parsed.toString() };
    }
    if (host.endsWith('bilibili.com')) {
      const bv = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i);
      if (bv && bv[1]) return { platform: 'bilibili', bvid: bv[1], sourceUrl: parsed.toString() };
    }
    return { platform: 'unsupported', sourceUrl: parsed.toString() };
  }

  function buildImportPayload({ title, text, sourceUrl = '', durationSec = 0, sourceType = 'chrome_extension' }) {
    return {
      title: String(title || '').trim().slice(0, 160) || '浏览器采集字幕',
      text: String(text || '').trim(),
      sourceUrl: String(sourceUrl || '').trim(),
      durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
      format: 'txt',
      sourceType: String(sourceType || 'chrome_extension').trim() || 'chrome_extension',
      autoProcess: true,
    };
  }

  async function inspectYoutubePage(info) {
    const expectedId = info.videoId;
    let player = null;

    try {
      const moviePlayer = document.querySelector('#movie_player');
      const liveResp = moviePlayer && typeof moviePlayer.getPlayerResponse === 'function'
        ? moviePlayer.getPlayerResponse()
        : null;
      if (liveResp && liveResp.videoDetails && liveResp.videoDetails.videoId === expectedId) {
        player = liveResp;
      }
    } catch {
      // ignore player access issues
    }

    if (!player) {
      const initial = window.ytInitialPlayerResponse;
      if (initial && initial.videoDetails && initial.videoDetails.videoId === expectedId) {
        player = initial;
      }
    }

    if (!player) {
      try {
        const res = await fetch(location.href, { credentials: 'include' });
        if (res.ok) {
          const html = await res.text();
          const parsed = extractBalancedJsonObject(html, 'ytInitialPlayerResponse =')
            || extractBalancedJsonObject(html, 'var ytInitialPlayerResponse =');
          if (parsed) player = parsed;
        }
      } catch {
        // ignore fallback fetch error
      }
    }

    const rawTracks = (player
      && player.captions
      && player.captions.playerCaptionsTracklistRenderer
      && player.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    const tracks = rankCaptionTracks(
      rawTracks.map((t) => ({ ...t, source: 'youtube_caption', videoId: expectedId })),
    );
    const title = String(
      (player && player.videoDetails && player.videoDetails.title)
      || document.title.replace(/\s*-\s*YouTube$/i, '')
      || 'YouTube 视频',
    ).trim();
    const durationSec = Math.max(0, Number((player && player.videoDetails && player.videoDetails.lengthSeconds) || 0) || 0);

    return {
      platform: 'youtube',
      videoId: expectedId,
      title,
      durationSec,
      sourceUrl: location.href,
      tracks,
      canServerAcquire: false,
    };
  }

  async function inspectBilibiliPage(info) {
    const bvid = info.bvid;
    let title = String(document.title.replace(/_哔哩哔哩.*$/i, '') || bvid).trim();
    let durationSec = 0;
    let cid = null;

    const initVideo = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.videoData;
    if (initVideo && (!initVideo.bvid || String(initVideo.bvid).toLowerCase() === bvid.toLowerCase())) {
      if (initVideo.title) title = String(initVideo.title).trim();
      if (initVideo.duration) durationSec = Math.max(0, Number(initVideo.duration) || 0);
      if (initVideo.cid) cid = initVideo.cid;
    }

    if (!cid) {
      try {
        const viewRes = await fetch(
          `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
          { credentials: 'include' },
        );
        if (viewRes.ok) {
          const viewJson = await viewRes.json();
          if (viewJson && viewJson.code === 0 && viewJson.data) {
            if (viewJson.data.title) title = String(viewJson.data.title).trim();
            if (viewJson.data.duration) durationSec = Math.max(0, Number(viewJson.data.duration) || 0);
            cid = viewJson.data.cid || null;
          }
        }
      } catch {
        // ignore view API failure
      }
    }

    let rawSubs = [];
    if (cid) {
      const endpoints = [
        `https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`,
        `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`,
      ];
      for (const endpoint of endpoints) {
        try {
          const subRes = await fetch(endpoint, { credentials: 'include' });
          if (!subRes.ok) continue;
          const subJson = await subRes.json();
          const list = subJson && subJson.data && subJson.data.subtitle && subJson.data.subtitle.subtitles;
          if (Array.isArray(list) && list.length > 0) {
            rawSubs = list;
            break;
          }
        } catch {
          // try next endpoint
        }
      }
    }

    const tracks = rankCaptionTracks(
      rawSubs.map((t) => ({ ...t, source: 'bilibili_caption' })),
    );

    return {
      platform: 'bilibili',
      bvid,
      title,
      durationSec,
      sourceUrl: location.href,
      tracks,
      canServerAcquire: true,
    };
  }

  async function inspectCurrentPage() {
    const info = detectVideoPlatform(location.href);
    if (info.platform === 'youtube') return inspectYoutubePage(info);
    if (info.platform === 'bilibili') return inspectBilibiliPage(info);
    return {
      platform: 'unsupported',
      sourceUrl: location.href,
      title: document.title || '',
      tracks: [],
      canServerAcquire: false,
    };
  }

  function findTranscriptParams(root) {
    if (!root || typeof root !== 'object') return '';
    const stack = [root];
    const seen = new WeakSet();
    let visited = 0;
    const MAX_NODES = 20000;
    while (stack.length > 0 && visited < MAX_NODES) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (seen.has(node)) continue;
      seen.add(node);
      visited += 1;

      if (
        node.getTranscriptEndpoint
        && typeof node.getTranscriptEndpoint === 'object'
        && typeof node.getTranscriptEndpoint.params === 'string'
        && node.getTranscriptEndpoint.params.trim()
      ) {
        return node.getTranscriptEndpoint.params.trim();
      }

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i -= 1) {
          const item = node[i];
          if (item && typeof item === 'object') stack.push(item);
        }
      } else {
        const keys = Object.keys(node);
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const val = node[keys[i]];
          if (val && typeof val === 'object') stack.push(val);
        }
      }
    }
    return '';
  }

  function extractSnippetText(snippet) {
    if (!snippet) return '';
    if (typeof snippet === 'string') return snippet;
    if (typeof snippet.simpleText === 'string') return snippet.simpleText;
    if (typeof snippet.content === 'string') return snippet.content;
    if (Array.isArray(snippet.runs)) {
      return snippet.runs.map((r) => String((r && r.text) || '')).join('');
    }
    return '';
  }

  function parseYoutubeTranscriptResponse(raw) {
    let data = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      try {
        data = JSON.parse(trimmed);
      } catch {
        return '';
      }
    }
    if (!data || typeof data !== 'object') return '';

    const lines = [];
    const stack = [data];
    const seen = new WeakSet();
    let visited = 0;
    const MAX_NODES = 50000;
    while (stack.length > 0 && visited < MAX_NODES) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (seen.has(node)) continue;
      seen.add(node);
      visited += 1;

      if (node.transcriptSegmentRenderer && typeof node.transcriptSegmentRenderer === 'object') {
        const t = extractSnippetText(node.transcriptSegmentRenderer.snippet);
        if (t) lines.push(decodeHtmlEntities(t));
        continue;
      }
      if (node.transcriptSegmentViewModel && typeof node.transcriptSegmentViewModel === 'object') {
        const vm = node.transcriptSegmentViewModel;
        const t = extractSnippetText(vm.snippet) || extractSnippetText(vm.text);
        if (t) lines.push(decodeHtmlEntities(t));
        continue;
      }

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i -= 1) {
          const item = node[i];
          if (item && typeof item === 'object') stack.push(item);
        }
      } else {
        const keys = Object.keys(node);
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const val = node[keys[i]];
          if (val && typeof val === 'object') stack.push(val);
        }
      }
    }
    return dedupeConsecutiveLines(lines);
  }

  async function resolveYoutubeInitialData(videoId) {
    try {
      const flexy = document.querySelector('ytd-watch-flexy');
      const flexyData = (flexy && (flexy.data || (flexy.__data && flexy.__data.data))) || null;
      if (flexyData) {
        const flexyVid = flexyData.currentVideoEndpoint
          && flexyData.currentVideoEndpoint.watchEndpoint
          && flexyData.currentVideoEndpoint.watchEndpoint.videoId;
        if (!videoId || !flexyVid || flexyVid === videoId) {
          if (findTranscriptParams(flexyData)) return flexyData;
        }
      }
    } catch {
      // ignore watch-flexy read errors
    }

    try {
      const init = window.ytInitialData;
      if (init) {
        const initVid = init.currentVideoEndpoint
          && init.currentVideoEndpoint.watchEndpoint
          && init.currentVideoEndpoint.watchEndpoint.videoId;
        if (!videoId || !initVid || initVid === videoId) {
          if (findTranscriptParams(init)) return init;
        }
      }
    } catch {
      // ignore global read errors
    }

    try {
      const res = await fetch(location.href, { credentials: 'include' });
      if (res.ok) {
        const html = await res.text();
        const parsed = extractBalancedJsonObject(html, 'var ytInitialData =')
          || extractBalancedJsonObject(html, 'ytInitialData =');
        if (parsed) return parsed;
      }
    } catch {
      // ignore html fetch errors
    }
    return null;
  }

  async function fetchYoutubeViaInnertube(videoId) {
    const initialData = await resolveYoutubeInitialData(videoId);
    const params = findTranscriptParams(initialData);
    if (!params) return '';

    const ytcfg = window.ytcfg;
    const context = (ytcfg && typeof ytcfg.get === 'function' && ytcfg.get('INNERTUBE_CONTEXT'))
      || { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' } };
    const apiKey = (ytcfg && typeof ytcfg.get === 'function' && ytcfg.get('INNERTUBE_API_KEY')) || '';
    const clientName = (ytcfg && typeof ytcfg.get === 'function' && ytcfg.get('INNERTUBE_CONTEXT_CLIENT_NAME')) || 1;
    const clientVersion = (ytcfg && typeof ytcfg.get === 'function' && ytcfg.get('INNERTUBE_CONTEXT_CLIENT_VERSION'))
      || (context.client && context.client.clientVersion)
      || '2.20250101.00.00';

    const endpoint = apiKey
      ? `https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false&key=${encodeURIComponent(apiKey)}`
      : 'https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false';

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Youtube-Client-Name': String(clientName),
          'X-Youtube-Client-Version': String(clientVersion),
        },
        body: JSON.stringify({ context, params }),
      });
      if (!res.ok) return '';
      return parseYoutubeTranscriptResponse(await res.text());
    } catch {
      return '';
    }
  }

  function findSignedTimedTextUrls(videoId, languageCode) {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
      return [];
    }
    const entries = performance.getEntriesByType('resource') || [];
    const seen = new Set();
    const out = [];
    const targetLang = String(languageCode || '').toLowerCase();

    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = String((entries[i] && entries[i].name) || '');
      if (!name || !name.includes('/api/timedtext') || seen.has(name)) continue;
      if (videoId && !name.includes(`v=${encodeURIComponent(videoId)}`) && !name.includes(`v=${videoId}`)) {
        continue;
      }
      seen.add(name);
      out.push(name);
    }

    function urlScore(u) {
      const hasPot = /[?&]pot=[^&]+/.test(u);
      const langMatch = targetLang && new RegExp(`[?&]lang=${targetLang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:&|$)`, 'i').test(u);
      if (hasPot && langMatch) return 0;
      if (hasPot) return 1;
      if (langMatch) return 2;
      return 3;
    }

    return out.sort((a, b) => urlScore(a) - urlScore(b));
  }

  async function fetchTimedTextUrl(rawUrl) {
    const url = normalizeTrackUrl(rawUrl);
    if (!url) return '';
    const sep = url.includes('?') ? '&' : '?';
    const json3Url = url.includes('fmt=') ? url : `${url}${sep}fmt=json3`;
    try {
      const r1 = await fetch(json3Url, { credentials: 'include' });
      if (r1.ok) {
        const parsed = parseYoutubeTimedText(await r1.text());
        if (parsed) return parsed;
      }
    } catch {
      // fallback to raw url
    }
    try {
      const r2 = await fetch(url, { credentials: 'include' });
      if (r2.ok) {
        const parsed = parseYoutubeTimedText(await r2.text());
        if (parsed) return parsed;
      }
    } catch {
      // ignore fetch error
    }
    return '';
  }

  async function fetchYoutubeViaPlayerCaptions(track, videoId) {
    const moviePlayer = document.querySelector('#movie_player');
    if (!moviePlayer) return '';
    const before = new Set(findSignedTimedTextUrls(videoId, track.languageCode));
    try {
      if (typeof moviePlayer.loadModule === 'function') {
        moviePlayer.loadModule('captions');
      }
      if (typeof moviePlayer.setOption === 'function') {
        moviePlayer.setOption('captions', 'track', { languageCode: track.languageCode || 'en' });
      }
    } catch {
      return '';
    }

    const deadline = Date.now() + 1600;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      const candidates = findSignedTimedTextUrls(videoId, track.languageCode);
      const fresh = candidates.filter((u) => !before.has(u) && /[?&]pot=[^&]+/.test(u));
      for (const candidate of fresh) {
        const text = await fetchTimedTextUrl(candidate);
        if (text && text.length >= 20) return text;
      }
    }
    return '';
  }

  function readYoutubeTranscriptDom() {
    const segs = Array.from(document.querySelectorAll(
      'ytd-transcript-segment-renderer .segment-text, yt-formatted-string.segment-text, transcript-segment-view-model .yt-core-attributed-string',
    ));
    if (segs.length === 0) return '';
    return dedupeConsecutiveLines(segs.map((el) => el.textContent || ''));
  }

  async function fetchTrackText(track) {
    if (!track || !track.baseUrl) return '';
    const url = normalizeTrackUrl(track.baseUrl);
    if (track.source === 'bilibili_caption') {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error(`读取 B 站字幕失败 (HTTP ${res.status})`);
      const raw = await res.text();
      return parseBilibiliSubtitleJson(raw);
    }

    const videoId = track.videoId || detectVideoPlatform(location.href).videoId || '';

    // 1. 优先复用播放器已发出的带 pot= 签名 /api/timedtext URL
    const cachedSigned = findSignedTimedTextUrls(videoId, track.languageCode).filter((u) => /[?&]pot=[^&]+/.test(u));
    for (const signedUrl of cachedSigned) {
      const text = await fetchTimedTextUrl(signedUrl);
      if (text && text.length >= 20) return text;
    }

    // 2. YouTube 原生 Innertube get_transcript（免 pot、无需展开右侧面板）
    const innertubeText = await fetchYoutubeViaInnertube(videoId);
    if (innertubeText && innertubeText.length >= 20) return innertubeText;

    // 3. 触发播放器 captions 模块以捕获带 pot= 签名的 /api/timedtext 请求
    const playerText = await fetchYoutubeViaPlayerCaptions(track, videoId);
    if (playerText && playerText.length >= 20) return playerText;

    // 4. 退回原始 baseUrl（json3 -> xml）
    const directText = await fetchTimedTextUrl(url);
    if (directText && directText.length >= 20) return directText;

    // 5. 页面已展开的转录面板 DOM 兜底
    return readYoutubeTranscriptDom();
  }

  const api = {
    decodeHtmlEntities,
    extractBalancedJsonObject,
    findTranscriptParams,
    parseYoutubeTimedText,
    parseYoutubeTranscriptResponse,
    parseBilibiliSubtitleJson,
    rankCaptionTracks,
    detectVideoPlatform,
    buildImportPayload,
    inspectCurrentPage,
    fetchTrackText,
  };

  if (typeof window !== 'undefined') {
    window.__SUPER_AGENT_EXT__ = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
