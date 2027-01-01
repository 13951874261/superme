/**
 * 独立媒体获取与 MediaAsset API 客户端（1B / 2A / 3A）
 * 解耦「独立下载 / 上传」与「下游转写 / 提纯」
 */

const isLocalDevHost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
const API_BASE =
  (typeof import.meta !== 'undefined' && (import.meta as any).env?.DEV && isLocalDevHost)
    ? 'http://localhost:3001'
    : '';

export type MediaAcquireMode = 'auto' | 'caption_first' | 'audio' | 'video';
export type MediaKind = 'audio' | 'video' | 'transcript';
export type MediaStatus = 'pending' | 'fetching' | 'ready' | 'failed' | 'expired';

export interface MediaAsset {
  assetId: string;
  userId: string;
  sourceType: string;
  sourceUrl: string;
  title: string;
  kind: MediaKind;
  status: MediaStatus;
  hasFile: boolean;
  downloadUrl: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  transcriptLength: number;
  transcriptPreview: string;
  errorCode: string;
  userMessage: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|m4v|avi)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|aac|flac)$/i;
const TRANSCRIPT_EXT_RE = /\.(srt|vtt|txt)$/i;

export const MAX_LOCAL_MEDIA_MB = 200;
export const MAX_LOCAL_MEDIA_BYTES = MAX_LOCAL_MEDIA_MB * 1024 * 1024;
export const DIRECT_MEDIA_UPLOAD_LIMIT = 25 * 1024 * 1024;
export const CHUNK_SIZE_BYTES = 5 * 1024 * 1024;

export const LOCAL_MEDIA_ACCEPT = 'video/*,audio/*,.mp3,.m4a,.wav,.ogg,.aac,.flac,.srt,.vtt,.txt';

export function isSupportedLocalMediaFile(file: Pick<File, 'name' | 'type'>): boolean {
  const name = String(file?.name || '');
  const type = String(file?.type || '').toLowerCase();
  if (VIDEO_EXT_RE.test(name) || AUDIO_EXT_RE.test(name) || TRANSCRIPT_EXT_RE.test(name)) {
    return true;
  }
  return type.startsWith('video/') || type.startsWith('audio/');
}

export async function acquireMedia(params: {
  url: string;
  mode?: MediaAcquireMode;
  title?: string;
}): Promise<{ taskId: string; asset: MediaAsset }> {
  const res = await fetch(`${API_BASE}/api/media/acquire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: params.url.trim(),
      mode: params.mode || 'auto',
      title: params.title || '',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.error || `发起媒体获取失败 (HTTP ${res.status})`);
  }
  return { taskId: data.taskId, asset: data.asset };
}

export async function uploadLocalMedia(
  file: File,
  options?: { onProgress?: (text: string) => void },
): Promise<MediaAsset> {
  if (!isSupportedLocalMediaFile(file)) {
    throw new Error('暂不支持该格式。请上传视频（mp4/mov/mkv/webm）、音频（mp3/m4a/wav/ogg）或字幕（srt/vtt/txt）。');
  }
  if (file.size > MAX_LOCAL_MEDIA_BYTES) {
    throw new Error(`文件超出单文件上限（${MAX_LOCAL_MEDIA_MB}MB），建议改传纯音频（.m4a / .mp3）或字幕文件。`);
  }

  if (file.size <= DIRECT_MEDIA_UPLOAD_LIMIT) {
    try {
      options?.onProgress?.(`正在上传 ${file.name}…`);
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`${API_BASE}/api/media/upload`, { method: 'POST', body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false || !data.asset) {
        throw new Error(data.error || `直传失败 (HTTP ${res.status})`);
      }
      return data.asset as MediaAsset;
    } catch (directErr: any) {
      if (file.size <= 1024 * 1024) {
        throw directErr;
      }
      options?.onProgress?.('直传受限，自动切换分片上传…');
    }
  }

  const uploadId = `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE_BYTES);
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * CHUNK_SIZE_BYTES;
    const end = Math.min(start + CHUNK_SIZE_BYTES, file.size);
    const chunk = file.slice(start, end);
    let ok = false;
    let retries = 3;
    while (retries > 0 && !ok) {
      try {
        options?.onProgress?.(`正在分片上传 (${i + 1}/${totalChunks})…`);
        const form = new FormData();
        form.append('uploadId', uploadId);
        form.append('chunkIndex', String(i));
        form.append('totalChunks', String(totalChunks));
        form.append('chunk', chunk, file.name);
        const res = await fetch(`${API_BASE}/api/materials/upload-chunk`, { method: 'POST', body: form });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        ok = true;
      } catch (err: any) {
        retries -= 1;
        if (retries <= 0) {
          throw new Error(`分片 (${i + 1}/${totalChunks}) 上传失败: ${err?.message || '网络中断'}`);
        }
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }

  options?.onProgress?.('正在合并分片并入库临时媒体区…');
  const mergeRes = await fetch(`${API_BASE}/api/media/merge-chunks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId,
      fileName: file.name,
      totalChunks,
      mimeType: file.type || '',
    }),
  });
  const mergeData = await mergeRes.json().catch(() => ({}));
  if (!mergeRes.ok || mergeData.success === false || !mergeData.asset) {
    throw new Error(mergeData.error || '分片合并失败');
  }
  return mergeData.asset as MediaAsset;
}

export async function listMediaAssets(limit = 15): Promise<MediaAsset[]> {
  const res = await fetch(`${API_BASE}/api/media/assets?limit=${limit}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.error || '读取媒体列表失败');
  }
  return Array.isArray(data.assets) ? data.assets : [];
}

export async function getMediaAsset(assetId: string): Promise<MediaAsset> {
  const res = await fetch(`${API_BASE}/api/media/assets/${encodeURIComponent(assetId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false || !data.asset) {
    throw new Error(data.error || '读取媒体详情失败');
  }
  return data.asset as MediaAsset;
}

export async function deleteMediaAsset(assetId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/media/assets/${encodeURIComponent(assetId)}`, {
    method: 'DELETE',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.error || '删除媒体资产失败');
  }
}

export async function processMediaAsset(
  assetId: string,
  params: { language?: string; subtitle?: string; topic?: string } = {},
): Promise<{ taskId: string; status: string; mode: MediaKind }> {
  const res = await fetch(`${API_BASE}/api/media/assets/${encodeURIComponent(assetId)}/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.error || '发起转写/提纯失败');
  }
  return { taskId: data.taskId, status: data.status, mode: data.mode };
}

export function resolveMediaDownloadUrl(asset: MediaAsset): string {
  if (!asset.downloadUrl) return '';
  return asset.downloadUrl.startsWith('http') ? asset.downloadUrl : `${API_BASE}${asset.downloadUrl}`;
}

export function getChromeExtensionDownloadUrl(): string {
  return `${API_BASE}/api/materials/chrome-extension.zip`;
}
