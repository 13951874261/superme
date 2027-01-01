const fs = require('fs');
const path = require('path');
const { validateUrl } = require('./urlValidator');
const {
  isPlatformVideoUrl,
  matchPlatformRule,
  getPlatformLabel,
  downloadMediaFromPlatformUrl,
  cleanupPlatformArtifacts,
} = require('./platformVideoDownloader');
const {
  MEDIA_ASSETS_ROOT,
  USER_QUOTA_BYTES,
  ensureUserAssetDir,
  sanitizeAssetFileName,
  createMediaAsset,
  updateMediaAsset,
  getUserTotalBytes,
  toPublicMediaAsset,
} = require('./mediaAssetService');

const MAX_LOCAL_MEDIA_BYTES = (parseInt(process.env.MAX_VIDEO_UPLOAD_MB, 10) || 200) * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 300_000;
const ALLOWED_TRANSCRIPT_SOURCES = new Set(['chrome_extension', 'youtube_caption', 'bilibili_caption', 'local_upload']);

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.aac', '.flac']);
const TRANSCRIPT_EXTS = new Set(['.srt', '.vtt', '.txt']);

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function classifyLocalMediaFile(fileName, mimeType = '') {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (VIDEO_EXTS.has(ext) || (!ext && mime.startsWith('video/'))) {
    return { kind: 'video', ext: ext || '.mp4', mimeType: MIME_BY_EXT[ext] || mime || 'video/mp4' };
  }
  if (AUDIO_EXTS.has(ext) || (!ext && mime.startsWith('audio/'))) {
    return { kind: 'audio', ext: ext || '.mp3', mimeType: MIME_BY_EXT[ext] || mime || 'audio/mpeg' };
  }
  if (TRANSCRIPT_EXTS.has(ext)) {
    return { kind: 'transcript', ext, mimeType: MIME_BY_EXT[ext] || 'text/plain; charset=utf-8' };
  }
  return null;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function parseSubtitleToPlainText(rawText, ext = '') {
  const normalizedExt = String(ext || '').toLowerCase();
  const input = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (normalizedExt === '.txt') {
    return input
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  const lines = input.split('\n');
  const out = [];
  let lastLine = '';
  for (let raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    if (/^WEBVTT\b/i.test(line)) continue;
    if (/^(NOTE|STYLE|REGION)\b/i.test(line)) continue;
    if (/^\d+$/.test(line)) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}/.test(line)) continue;
    line = decodeHtmlEntities(line.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!line || line === lastLine) continue;
    out.push(line);
    lastLine = line;
  }
  return out.join('\n').trim();
}

function moveFileSafe(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      fs.copyFileSync(srcPath, destPath);
      try { fs.unlinkSync(srcPath); } catch {}
      return;
    }
    throw err;
  }
}

function mapFriendlyMediaError(err) {
  const code = String(err?.code || '').trim();
  const msg = String(err?.message || err || '').trim();

  if (code === 'PLATFORM_BOT_BLOCKED' || /人机|bot|captcha|not a bot|sign in|412|403/i.test(msg)) {
    return {
      errorCode: 'PLATFORM_BOT_BLOCKED',
      userMessage: '该视频链接当前限制了云端自动获取。请直接拖入本地音频 / 视频文件，或上传字幕文件（.srt / .vtt / .txt）继续学习。',
    };
  }
  if (code === 'UNSUPPORTED_FORMAT' || /不支持|格式/i.test(msg)) {
    return {
      errorCode: 'UNSUPPORTED_FORMAT',
      userMessage: '暂不支持该文件格式。请上传视频（mp4/mov/mkv/webm）、音频（mp3/m4a/wav/ogg）或字幕（srt/vtt/txt）。',
    };
  }
  if (code === 'FILE_TOO_LARGE' || /过大|配额|超出/i.test(msg)) {
    return {
      errorCode: 'FILE_TOO_LARGE',
      userMessage: msg.replace(/[A-Z0-9_]{6,}/g, '').trim() || '文件超出大小或空间限制，建议改传纯音频文件（.m4a / .mp3）或字幕。',
    };
  }
  if (code === 'NETWORK_TIMEOUT' || /timeout|ETIMEDOUT|ECONN|不可达|network/i.test(msg)) {
    return {
      errorCode: 'NETWORK_TIMEOUT',
      userMessage: '网络连接超时，暂时无法获取该链接内容，请稍后重试或改用本地文件导入。',
    };
  }
  const stripped = msg.replace(/\bYTDLP_[A-Z0-9_]+\b/g, '').replace(/\bcookies\.txt\b/gi, '登录信息').trim();
  return {
    errorCode: code || 'DOWNLOAD_FAILED',
    userMessage: stripped ? `媒体获取失败：${stripped.slice(0, 140)}` : '媒体获取失败，请改用本地文件或字幕上传。',
  };
}

function extractBalancedJsonObject(text, marker) {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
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
        if (!Array.isArray(ev.segs)) continue;
        const line = ev.segs.map((s) => String(s.utf8 || '')).join('').replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
      }
      return lines.join('\n').trim();
    } catch {
      return '';
    }
  }
  const matches = Array.from(text.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/gi));
  const lines = [];
  for (const m of matches) {
    const line = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (line) lines.push(line);
  }
  return lines.join('\n').trim();
}

/**
 * 轻量无下载字幕快轨：尝试直接读取 YouTube 页面内嵌 captionTracks。
 * 失败时返回 null，由上层按需降级到音视频下载或引导本地上传。
 */
async function tryExtractYoutubeCaptions(urlString, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const pageRes = await fetchImpl(urlString, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!pageRes || !pageRes.ok) return null;
    const html = await pageRes.text();
    const player = extractBalancedJsonObject(html, 'ytInitialPlayerResponse =')
      || extractBalancedJsonObject(html, 'var ytInitialPlayerResponse =');
    const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    const preferred = tracks.find((t) => /^en\b/i.test(t.languageCode) && t.kind !== 'asr')
      || tracks.find((t) => /^en\b/i.test(t.languageCode))
      || tracks[0];
    if (!preferred?.baseUrl) return null;

    const sep = preferred.baseUrl.includes('?') ? '&' : '?';
    const captionUrl = `${preferred.baseUrl}${sep}fmt=json3`;
    const capRes = await fetchImpl(captionUrl, { method: 'GET', signal: controller.signal });
    if (!capRes || !capRes.ok) return null;
    const capRaw = await capRes.text();
    const transcriptText = parseYoutubeTimedText(capRaw);
    if (!transcriptText || transcriptText.length < 40) return null;

    return {
      title: String(player?.videoDetails?.title || 'YouTube 字幕').trim(),
      durationSec: Math.max(0, Number(player?.videoDetails?.lengthSeconds || 0) || 0),
      transcriptText,
      languageCode: preferred.languageCode || 'en',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function importLocalMediaAsset({
  db,
  userId,
  tempFilePath,
  originalName,
  mimeType = '',
  sizeBytes,
  maxBytes = MAX_LOCAL_MEDIA_BYTES,
  quotaBytes = USER_QUOTA_BYTES,
  assetsRoot = MEDIA_ASSETS_ROOT,
}) {
  const safeOriginal = sanitizeAssetFileName(originalName, 'upload.bin');
  const classified = classifyLocalMediaFile(safeOriginal, mimeType);
  if (!classified) {
    try { if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
    const err = new Error('不支持的文件格式，请上传音视频或字幕文件');
    err.code = 'UNSUPPORTED_FORMAT';
    err.statusCode = 400;
    throw err;
  }

  const statSize = sizeBytes != null ? Number(sizeBytes) : fs.statSync(tempFilePath).size;
  if (statSize > maxBytes) {
    try { if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    const err = new Error(`文件过大，超过单文件上限 (${maxMb}MB)`);
    err.code = 'FILE_TOO_LARGE';
    err.statusCode = 400;
    throw err;
  }

  const used = getUserTotalBytes(db, userId);
  if (used + statSize > quotaBytes) {
    try { if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
    const err = new Error('当前账号临时媒体空间已满，请先清理旧文件后再上传。');
    err.code = 'FILE_TOO_LARGE';
    err.statusCode = 400;
    throw err;
  }

  if (classified.kind === 'transcript') {
    const rawText = fs.readFileSync(tempFilePath, 'utf8');
    try { fs.unlinkSync(tempFilePath); } catch {}
    const transcriptText = parseSubtitleToPlainText(rawText, classified.ext);
    if (!transcriptText) {
      const err = new Error('字幕文件内容为空或格式无法识别');
      err.code = 'UNSUPPORTED_FORMAT';
      err.statusCode = 400;
      throw err;
    }
    const row = createMediaAsset(db, {
      userId,
      sourceType: 'local_upload',
      title: safeOriginal,
      kind: 'transcript',
      status: 'ready',
      transcriptText,
      mimeType: classified.mimeType,
      sizeBytes: Buffer.byteLength(transcriptText, 'utf8'),
    });
    return toPublicMediaAsset(row);
  }

  const rowDraft = createMediaAsset(db, {
    userId,
    sourceType: 'local_upload',
    title: safeOriginal,
    kind: classified.kind,
    status: 'fetching',
    mimeType: classified.mimeType,
    sizeBytes: statSize,
  });
  const userDir = ensureUserAssetDir(userId, assetsRoot);
  const destPath = path.join(userDir, `${rowDraft.id}${classified.ext}`);
  moveFileSafe(tempFilePath, destPath);
  const finalSize = fs.statSync(destPath).size;
  const updated = updateMediaAsset(db, rowDraft.id, userId, {
    status: 'ready',
    filePath: destPath,
    sizeBytes: finalSize,
  });
  return toPublicMediaAsset(updated);
}

async function downloadDirectUrlWithSsrf(urlString, destPath, { maxBytes = MAX_LOCAL_MEDIA_BYTES, validateUrlFn = validateUrl, fetchImpl = fetch } = {}) {
  let currentUrl = urlString;
  let response = null;
  for (let i = 0; i <= 3; i += 1) {
    if (!await validateUrlFn(currentUrl)) {
      const err = new Error('视频链接或重定向目标为非法或受限内部地址');
      err.code = 'INVALID_URL';
      throw err;
    }
    response = await fetchImpl(currentUrl, { redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc || i === 3) throw new Error('链接重定向失败');
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    break;
  }
  if (!response || !response.ok) {
    throw new Error(`下载失败 (HTTP ${response ? response.status : 0})`);
  }
  const len = Number(response.headers.get('content-length') || 0);
  if (len > maxBytes) {
    const err = new Error(`文件过大，超过单文件上限 (${Math.round(maxBytes / (1024 * 1024))}MB)`);
    err.code = 'FILE_TOO_LARGE';
    throw err;
  }
  const stream = fs.createWriteStream(destPath);
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        const err = new Error(`文件过大，超过单文件上限 (${Math.round(maxBytes / (1024 * 1024))}MB)`);
        err.code = 'FILE_TOO_LARGE';
        throw err;
      }
      stream.write(Buffer.from(value));
    }
  } finally {
    stream.end();
  }
  await new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
  return { sizeBytes: total, mimeType: response.headers.get('content-type') || 'video/mp4' };
}

/**
 * 独立媒体获取执行器：将链接转化为可下载/可下游引用的 MediaAsset。
 * 优先级（1B/2A）：YouTube 优先字幕快轨 → 降级平台下载 → 友好报错引导本地上传。
 */
async function acquireMediaFromUrl({
  db,
  assetId,
  userId,
  url,
  mode = 'auto',
  taskId,
  assetsRoot = MEDIA_ASSETS_ROOT,
  deps = {},
}) {
  const validate = deps.validateUrl || validateUrl;
  const extractCaptions = deps.tryExtractYoutubeCaptions || tryExtractYoutubeCaptions;
  const downloadPlatform = deps.downloadMediaFromPlatformUrl || downloadMediaFromPlatformUrl;
  const downloadDirect = deps.downloadDirectUrlWithSsrf || downloadDirectUrlWithSsrf;
  const taskQueue = deps.taskQueue || null;
  const maxMb = parseInt(process.env.MAX_VIDEO_UPLOAD_MB, 10) || 200;

  const log = (patch) => {
    if (taskQueue && taskId) taskQueue.updateTask(taskId, patch);
  };

  try {
    updateMediaAsset(db, assetId, userId, { status: 'fetching', errorCode: '', userMessage: '' });
    log({ status: 'running', progress: 10, logs: ['正在校验链接安全性…'] });

    const valid = await validate(url);
    if (!valid) {
      const err = new Error('链接地址无效或受限');
      err.code = 'INVALID_URL';
      throw err;
    }

    const platformRule = matchPlatformRule(url);
    const label = isPlatformVideoUrl(url) ? getPlatformLabel(url) : '网络媒体';

    if (platformRule?.id === 'youtube' && (mode === 'auto' || mode === 'caption_first')) {
      log({ progress: 25, logs: ['正在尝试直接获取 YouTube 字幕（免下载快轨）…'] });
      const caption = await extractCaptions(url);
      if (caption && caption.transcriptText && caption.transcriptText.length >= 40) {
        const updated = updateMediaAsset(db, assetId, userId, {
          sourceType: 'youtube_caption',
          title: caption.title || 'YouTube 字幕',
          kind: 'transcript',
          status: 'ready',
          transcriptText: caption.transcriptText,
          mimeType: 'text/plain; charset=utf-8',
          sizeBytes: Buffer.byteLength(caption.transcriptText, 'utf8'),
          durationSec: caption.durationSec || 0,
        });
        const pub = toPublicMediaAsset(updated);
        log({
          status: 'completed',
          progress: 100,
          logs: [`字幕获取成功（约 ${caption.transcriptText.length} 字符），可直接送入提纯学习。`],
          result: { asset: pub },
        });
        return pub;
      }
      log({ progress: 40, logs: ['未直接检测到可用字幕，正在尝试获取音频…'] });
    }

    const userDir = ensureUserAssetDir(userId, assetsRoot);
    if (platformRule) {
      const desiredMode = mode === 'video' ? 'video' : 'audio';
      log({ progress: 45, logs: [`正在从 ${label} 获取${desiredMode === 'video' ? '视频' : '音频'}…`] });
      const downloaded = await downloadPlatform(url, taskId || assetId, { maxMb, mode: desiredMode });
      const ext = path.extname(downloaded.filePath).toLowerCase() || (downloaded.kind === 'video' ? '.mp4' : '.mp3');
      const destPath = path.join(userDir, `${assetId}${ext}`);
      moveFileSafe(downloaded.filePath, destPath);
      const sizeBytes = fs.statSync(destPath).size;
      const updated = updateMediaAsset(db, assetId, userId, {
        sourceType: platformRule.id === 'bilibili' ? 'bilibili_download' : 'youtube_download',
        kind: downloaded.kind,
        status: 'ready',
        filePath: destPath,
        mimeType: downloaded.mimeType,
        sizeBytes,
      });
      const pub = toPublicMediaAsset(updated);
      log({
        status: 'completed',
        progress: 100,
        logs: [`${label} ${downloaded.kind === 'video' ? '视频' : '音频'}已就绪（${(sizeBytes / 1048576).toFixed(2)} MB）。`],
        result: { asset: pub },
      });
      return pub;
    }

    const urlExt = path.extname(new URL(url).pathname || '').toLowerCase();
    const safeExt = (VIDEO_EXTS.has(urlExt) || AUDIO_EXTS.has(urlExt)) ? urlExt : '.mp4';
    const destPath = path.join(userDir, `${assetId}${safeExt}`);
    log({ progress: 45, logs: ['正在下载直链媒体文件…'] });
    const direct = await downloadDirect(url, destPath, { maxBytes: maxMb * 1024 * 1024, validateUrlFn: validate });
    const kind = AUDIO_EXTS.has(safeExt) || String(direct.mimeType).startsWith('audio/') ? 'audio' : 'video';
    const updated = updateMediaAsset(db, assetId, userId, {
      sourceType: 'direct_url',
      kind,
      status: 'ready',
      filePath: destPath,
      mimeType: direct.mimeType || MIME_BY_EXT[safeExt] || 'application/octet-stream',
      sizeBytes: direct.sizeBytes,
    });
    const pub = toPublicMediaAsset(updated);
    log({
      status: 'completed',
      progress: 100,
      logs: [`媒体下载完成（${(direct.sizeBytes / 1048576).toFixed(2)} MB）。`],
      result: { asset: pub },
    });
    return pub;
  } catch (err) {
    cleanupPlatformArtifacts(taskId || assetId);
    const friendly = mapFriendlyMediaError(err);
    const updated = updateMediaAsset(db, assetId, userId, {
      status: 'failed',
      errorCode: friendly.errorCode,
      userMessage: friendly.userMessage,
    });
    log({
      status: 'failed',
      progress: 100,
      error: friendly.userMessage,
      logs: [friendly.userMessage],
      result: updated ? { asset: toPublicMediaAsset(updated) } : undefined,
    });
    const outErr = new Error(friendly.userMessage);
    outErr.code = friendly.errorCode;
    throw outErr;
  }
}

/**
 * 唯一桥接入口：将就绪的 MediaAsset 引用进现有转写 / 提纯链路。
 * 对音频/视频强制 keepVideo: true，防止下游转写清理掉独立资产文件。
 */
async function dispatchAssetToProcessing({
  asset,
  userId,
  language = 'auto',
  subtitle = '',
  topic = '',
  userCurrentProfile = '',
  taskQueue,
  startTranscribeTaskImpl,
  processTranscriptImpl,
}) {
  if (!asset || asset.user_id !== userId) {
    const err = new Error('未找到对应的媒体资产');
    err.statusCode = 404;
    throw err;
  }
  if (asset.status !== 'ready') {
    const err = new Error('该媒体尚未就绪，暂无法开始处理');
    err.statusCode = 400;
    throw err;
  }

  if (asset.kind === 'transcript') {
    if (!String(asset.transcript_text || '').trim()) {
      const err = new Error('字幕正文为空，无法进入提纯');
      err.statusCode = 400;
      throw err;
    }
    const task = taskQueue.createTask('material', `字幕提纯: ${asset.title}`, { userId });
    Promise.resolve().then(() => processTranscriptImpl({
      taskId: task.id,
      userId,
      topic: topic || asset.title,
      fileName: asset.title.endsWith('.md') || asset.title.endsWith('.txt') ? asset.title : `${asset.title}.md`,
      text: asset.transcript_text,
      userCurrentProfile,
    })).catch((err) => {
      taskQueue.updateTask(task.id, {
        status: 'failed',
        progress: 100,
        error: err.message,
        logs: [`提纯失败: ${err.message}`],
      });
    });
    return { taskId: task.id, status: task.status, mode: 'transcript' };
  }

  if (!asset.file_path || !fs.existsSync(asset.file_path)) {
    const err = new Error('媒体文件已过期或不存在，请重新获取');
    err.statusCode = 404;
    throw err;
  }

  const task = taskQueue.createTask('video', `媒体转写: ${asset.title}`, { userId });
  startTranscribeTaskImpl(task.id, {
    url: null,
    filePath: asset.file_path,
    fileName: asset.title,
    language,
    subtitle: subtitle || topic || asset.title,
    keepVideo: true,
  });
  return { taskId: task.id, status: task.status, mode: asset.kind };
}

function sanitizeHttpSourceUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString().slice(0, 2048);
  } catch {
    return '';
  }
}

function importTranscriptMediaAsset({
  db,
  userId,
  title,
  text,
  sourceUrl = '',
  durationSec = 0,
  format = 'txt',
  sourceType = 'chrome_extension',
}) {
  const fmt = String(format || 'txt').trim().toLowerCase().replace(/^\./, '');
  let transcriptText = '';
  if (fmt === 'json3' || fmt === 'xml') {
    transcriptText = parseYoutubeTimedText(text);
  } else if (fmt === 'srt' || fmt === 'vtt') {
    transcriptText = parseSubtitleToPlainText(text, `.${fmt}`);
  } else {
    transcriptText = parseSubtitleToPlainText(text, '.txt');
  }

  if (!transcriptText || transcriptText.length < 20) {
    const err = new Error('字幕正文过短或为空，无法导入');
    err.code = 'TRANSCRIPT_TOO_SHORT';
    err.statusCode = 400;
    throw err;
  }
  if (transcriptText.length > MAX_TRANSCRIPT_CHARS) {
    const err = new Error('字幕内容超出上限，请分段导入');
    err.code = 'FILE_TOO_LARGE';
    err.statusCode = 400;
    throw err;
  }

  const safeTitle = String(title || '').trim().slice(0, 160) || '浏览器采集字幕';
  const safeSourceUrl = sanitizeHttpSourceUrl(sourceUrl);
  const safeSourceType = ALLOWED_TRANSCRIPT_SOURCES.has(String(sourceType || '').trim())
    ? String(sourceType).trim()
    : 'chrome_extension';
  const safeDuration = Math.max(0, Math.round(Number(durationSec) || 0));

  const row = createMediaAsset(db, {
    userId,
    sourceType: safeSourceType,
    sourceUrl: safeSourceUrl,
    title: safeTitle,
    kind: 'transcript',
    status: 'ready',
    transcriptText,
    mimeType: 'text/plain; charset=utf-8',
    sizeBytes: Buffer.byteLength(transcriptText, 'utf8'),
    durationSec: safeDuration,
  });
  return toPublicMediaAsset(row);
}

module.exports = {
  MAX_LOCAL_MEDIA_BYTES,
  MAX_TRANSCRIPT_CHARS,
  classifyLocalMediaFile,
  parseSubtitleToPlainText,
  parseYoutubeTimedText,
  mapFriendlyMediaError,
  tryExtractYoutubeCaptions,
  importLocalMediaAsset,
  importTranscriptMediaAsset,
  downloadDirectUrlWithSsrf,
  acquireMediaFromUrl,
  dispatchAssetToProcessing,
};
