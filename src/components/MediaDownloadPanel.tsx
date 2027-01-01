import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileAudio,
  FileText,
  FileVideo,
  Languages,
  Link,
  Loader2,
  Play,
  Puzzle,
  RefreshCw,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import YoutubePreflightPanel from './YoutubePreflightPanel';
import YoutubeSetupGuideModal from './YoutubeSetupGuideModal';
import {
  acquireMedia,
  deleteMediaAsset,
  getChromeExtensionDownloadUrl,
  getMediaAsset,
  isSupportedLocalMediaFile,
  listMediaAssets,
  LOCAL_MEDIA_ACCEPT,
  MAX_LOCAL_MEDIA_MB,
  MediaAsset,
  processMediaAsset,
  resolveMediaDownloadUrl,
  uploadLocalMedia,
} from '../services/mediaAPI';

export interface MediaDownloadPanelProps {
  topicHint?: string;
  onTaskCreated: (taskId: string, taskType?: 'video' | 'material') => void;
  onMediaChange?: (media: { type: 'file' | 'url'; file?: File; url?: string } | null) => void;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderKindMeta(kind: MediaAsset['kind']) {
  if (kind === 'transcript') {
    return { label: '字幕', icon: FileText, color: 'text-emerald-600 bg-emerald-50 border-emerald-200' };
  }
  if (kind === 'audio') {
    return { label: '音频', icon: FileAudio, color: 'text-blue-600 bg-blue-50 border-blue-200' };
  }
  return { label: '视频', icon: FileVideo, color: 'text-orange-600 bg-orange-50 border-orange-200' };
}

export default function MediaDownloadPanel({
  topicHint = '',
  onTaskCreated,
  onMediaChange,
}: MediaDownloadPanelProps) {
  const [mediaUrl, setMediaUrl] = useState('');
  const [keepFullVideo, setKeepFullVideo] = useState(false);
  const [language, setLanguage] = useState('auto');
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [isAcquiring, setIsAcquiring] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [processingAssetId, setProcessingAssetId] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [showExtSteps, setShowExtSteps] = useState(false);
  const [showAdminCompat, setShowAdminCompat] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadAssets = useCallback(async () => {
    setLoadingAssets(true);
    try {
      const list = await listMediaAssets(15);
      setAssets(list);
    } catch {
      // ignore initial list failure silently when offline
    } finally {
      setLoadingAssets(false);
    }
  }, []);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  // 仅在存在 pending/fetching 资产且页面可见时轮询状态，全部结束后自动停轮询
  useEffect(() => {
    const activeIds = assets
      .filter((a) => a.status === 'pending' || a.status === 'fetching')
      .map((a) => a.assetId);
    if (activeIds.length === 0) return;

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void (async () => {
        const updates = await Promise.all(
          activeIds.map((id) => getMediaAsset(id).catch(() => null)),
        );
        const map = new Map<string, MediaAsset>();
        for (const item of updates) {
          if (item) map.set(item.assetId, item);
        }
        if (map.size > 0) {
          setAssets((prev) => prev.map((a) => map.get(a.assetId) || a));
        }
      })();
    }, 2500);

    return () => window.clearInterval(timer);
  }, [assets]);

  const handleAcquireFromUrl = async () => {
    const trimmed = mediaUrl.trim();
    if (!trimmed) {
      setError('请先粘贴 YouTube / 哔哩哔哩或直链视频/音频地址');
      return;
    }
    setIsAcquiring(true);
    setError(null);
    setStatusText(keepFullVideo ? '正在创建完整视频下载任务…' : '正在创建媒体获取任务（优先字幕/音频）…');
    try {
      onMediaChange?.({ type: 'url', url: trimmed });
      const { asset } = await acquireMedia({
        url: trimmed,
        mode: keepFullVideo ? 'video' : 'auto',
      });
      setAssets((prev) => [asset, ...prev.filter((item) => item.assetId !== asset.assetId)]);
      setMediaUrl('');
      setStatusText('已加入获取队列，就绪后可独立下载或一键送入提纯。');
    } catch (err: any) {
      setError(err?.message || '发起媒体获取失败，请稍后重试');
      setStatusText(null);
    } finally {
      setIsAcquiring(false);
    }
  };

  const handleLocalFile = async (file: File) => {
    if (!isSupportedLocalMediaFile(file)) {
      setError('暂不支持该格式。请拖入视频（mp4/mov/mkv/webm）、音频（mp3/m4a/wav/ogg）或字幕（srt/vtt/txt）。');
      return;
    }
    setIsUploading(true);
    setError(null);
    setStatusText(`正在上传 ${file.name}…`);
    try {
      onMediaChange?.({ type: 'file', file });
      const asset = await uploadLocalMedia(file, {
        onProgress: (msg) => setStatusText(msg),
      });
      setAssets((prev) => [asset, ...prev.filter((item) => item.assetId !== asset.assetId)]);
      setStatusText(
        asset.kind === 'transcript'
          ? '字幕已解析入库，点击「直接提纯学习」即可生成词句与导图。'
          : '文件已加入临时媒体区，可下载或点击「转写并提纯」。',
      );
    } catch (err: any) {
      setError(err?.message || '上传失败，请重试');
      setStatusText(null);
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') setIsDragActive(true);
    else if (e.type === 'dragleave') setIsDragActive(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleLocalFile(file);
  };

  const handleProcessAsset = async (asset: MediaAsset) => {
    setProcessingAssetId(asset.assetId);
    setError(null);
    try {
      const res = await processMediaAsset(asset.assetId, {
        language,
        subtitle: topicHint || asset.title,
        topic: topicHint || asset.title,
      });
      onTaskCreated(res.taskId, res.mode === 'transcript' ? 'material' : 'video');
      setStatusText(
        res.mode === 'transcript'
          ? '已发起字幕提纯，请到后台任务中心查看进度。'
          : '已发起转写并提纯（原文件仍保留 24 小时），请到后台任务中心查看进度。',
      );
    } catch (err: any) {
      setError(err?.message || '发起处理失败');
    } finally {
      setProcessingAssetId(null);
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    setError(null);
    try {
      await deleteMediaAsset(assetId);
      setAssets((prev) => prev.filter((item) => item.assetId !== assetId));
    } catch (err: any) {
      setError(err?.message || '删除失败');
    }
  };

  const busy = isAcquiring || isUploading;

  return (
    <div className="space-y-4">
      {/* 区块 1：独立获取媒体 */}
      <div className="space-y-3">
        <div className="flex flex-col gap-2">
          <label className="text-xs font-bold text-gray-500 uppercase tracking-wider flex items-center gap-1">
            <Link className="w-3.5 h-3.5 text-[var(--color-primary)]" />
            第一步：独立获取 / 下载媒体
          </label>
          <div className="flex gap-2 items-stretch">
            <input
              type="text"
              value={mediaUrl}
              onChange={(e) => setMediaUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy && mediaUrl.trim()) {
                  void handleAcquireFromUrl();
                }
              }}
              placeholder="粘贴 YouTube / B站链接，或 MP4 / MP3 直链"
              className="flex-1 min-w-0 px-3 py-2.5 bg-[var(--color-surface-mid)] border border-[var(--color-border)] rounded-[var(--radius-md)] text-xs focus:border-[var(--color-primary)] focus:bg-white focus:outline-none"
              disabled={busy}
            />
            <button
              type="button"
              onClick={() => void handleAcquireFromUrl()}
              disabled={busy || !mediaUrl.trim()}
              className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white rounded-[var(--radius-md)] text-xs font-bold transition-colors disabled:opacity-40 cursor-pointer"
            >
              {isAcquiring ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              获取
            </button>
          </div>
          <label className="inline-flex items-center gap-2 text-[11px] text-gray-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={keepFullVideo}
              onChange={(e) => setKeepFullVideo(e.target.checked)}
              disabled={busy}
              className="rounded border-gray-300"
            />
            <span>同时保留完整视频 (MP4)</span>
            <span className="text-[10px] text-gray-400">（默认优先提取字幕或音频，速度快且省流量）</span>
          </label>
        </div>

        <div className="relative flex py-0.5 items-center">
          <div className="flex-grow border-t border-gray-200" />
          <span className="flex-shrink mx-3 text-[10px] text-gray-400 font-bold uppercase tracking-wider">或直接上传本地文件</span>
          <div className="flex-grow border-t border-gray-200" />
        </div>

        <div
          onDragEnter={handleDrag}
          onDragOver={handleDrag}
          onDragLeave={handleDrag}
          onDrop={handleDrop}
          onClick={() => !busy && fileInputRef.current?.click()}
          className={`group border-2 border-dashed rounded-[var(--radius-md)] p-4 text-center cursor-pointer transition-all ${
            isDragActive
              ? 'border-[var(--color-primary)] bg-[var(--color-primary-light)]'
              : 'border-[var(--color-border)] hover:border-[var(--color-primary)] bg-white'
          } ${busy ? 'opacity-50 cursor-not-allowed' : ''}`}
        >
          <input
            type="file"
            ref={fileInputRef}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleLocalFile(file);
            }}
            accept={LOCAL_MEDIA_ACCEPT}
            className="hidden"
            disabled={busy}
          />
          <div className="flex flex-col items-center gap-1">
            {isUploading ? (
              <Loader2 className="w-7 h-7 animate-spin text-[var(--color-primary)]" />
            ) : (
              <UploadCloud className="w-7 h-7 text-gray-400 group-hover:text-[var(--color-primary)] transition-colors" />
            )}
            <p className="text-xs font-bold text-gray-700">拖入音频 / 视频 / 字幕文件（推荐纯音频或字幕）</p>
            <p className="text-[10px] text-gray-400">
              支持 .mp3 / .m4a / .wav / .mp4 / .mov / .srt / .vtt / .txt（单文件 ≤ {MAX_LOCAL_MEDIA_MB}MB）
            </p>
          </div>
        </div>

        <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <Puzzle className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs font-bold text-indigo-950">浏览器采集插件（推荐：YouTube / B站 一键采集提纯）</p>
                <p className="text-[10px] text-indigo-700/80">在您的 Chrome 内直接抓取字幕，免 SSH 隧道与 Cookie 配置</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <a
                href={getChromeExtensionDownloadUrl()}
                download="SuperAgent-Chrome采集插件.zip"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[10px] font-bold transition-colors"
              >
                <Download className="w-3 h-3" />
                下载插件包
              </a>
              <button
                type="button"
                onClick={() => setShowExtSteps((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white hover:bg-indigo-100/70 text-indigo-700 border border-indigo-200 rounded-lg text-[10px] font-bold cursor-pointer"
              >
                {showExtSteps ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                3 步安装说明
              </button>
            </div>
          </div>
          {showExtSteps && (
            <ol className="list-decimal list-inside space-y-1 text-[11px] text-indigo-900 bg-white/80 border border-indigo-100 rounded-lg px-3 py-2 leading-relaxed">
              <li>解压 <code className="text-[10px] bg-indigo-50 px-1 py-0.5 rounded">SuperAgent-Chrome采集插件.zip</code> 到固定文件夹（请勿删除该文件夹）。</li>
              <li>在 Chrome 地址栏输入 <code className="text-[10px] bg-indigo-50 px-1 py-0.5 rounded">chrome://extensions</code> 并开启右上角「开发者模式」。</li>
              <li>点击「加载已解压的扩展程序」选中解压目录；观看 YouTube / B站 视频时点插件图标即可「一键采集并提纯」。</li>
            </ol>
          )}
        </div>
      </div>

      {/* 提示与报错 */}
      {error && (
        <div className="p-2.5 bg-red-50 text-red-600 border border-red-100 rounded-xl text-xs flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {statusText && !error && (
        <div className="p-2.5 bg-orange-50 text-orange-700 border border-orange-100 rounded-xl text-[11px] flex items-center gap-2">
          <Sparkles className="w-3.5 h-3.5 shrink-0 text-[var(--color-primary)]" />
          <span>{statusText}</span>
        </div>
      )}

      {/* 区块 2：已获取媒体列表（24h 临时区） */}
      <div className="space-y-2 border-t border-gray-200 pt-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-bold text-gray-600 uppercase tracking-wider">第二步：已获取媒体（保留 24h）</span>
            <span className="text-[10px] text-gray-400">({assets.length})</span>
          </div>
          <div className="flex items-center gap-2">
            <label className="inline-flex items-center gap-1 text-[10px] text-gray-500">
              <Languages className="w-3 h-3" />
              <select
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="px-1.5 py-0.5 bg-white border border-gray-200 rounded text-[10px]"
              >
                <option value="auto">自动</option>
                <option value="en">英语</option>
                <option value="zh">中文</option>
                <option value="ja">日语</option>
                <option value="es">西语</option>
                <option value="fr">法语</option>
                <option value="de">德语</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => void loadAssets()}
              disabled={loadingAssets}
              title="刷新列表"
              className="p-1 text-gray-400 hover:text-gray-700 rounded cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingAssets ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {assets.length === 0 ? (
          <div className="rounded-xl border border-dashed border-gray-200 bg-white/70 p-4 text-center text-[11px] text-gray-400">
            暂无已获取媒体。可通过上方粘贴链接或拖入本地音/视频/字幕文件。
          </div>
        ) : (
          <div className="space-y-2 max-h-[240px] overflow-y-auto pr-0.5">
            {assets.map((asset) => {
              const meta = renderKindMeta(asset.kind);
              const Icon = meta.icon;
              const isWorking = asset.status === 'pending' || asset.status === 'fetching';
              const isReady = asset.status === 'ready';
              const isFailed = asset.status === 'failed';
              return (
                <div
                  key={asset.assetId}
                  className="bg-white rounded-xl border border-gray-200 p-3 space-y-2 shadow-sm"
                >
                  <div className="flex items-start gap-2">
                    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-bold shrink-0 ${meta.color}`}>
                      <Icon className="w-3 h-3" />
                      {meta.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-gray-800 truncate" title={asset.title}>
                        {asset.title}
                      </p>
                      <p className="text-[10px] text-gray-400 mt-0.5">
                        {asset.kind === 'transcript'
                          ? `${asset.transcriptLength} 字`
                          : formatSize(asset.sizeBytes)}
                        {' · '}
                        {isWorking && '获取中…'}
                        {isReady && '已就绪'}
                        {isFailed && '未获取到'}
                        {asset.status === 'expired' && '已过期'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteAsset(asset.assetId)}
                      title="删除"
                      className="p-1 text-gray-300 hover:text-red-500 rounded cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {isWorking && (
                    <div className="flex items-center gap-1.5 text-[10px] text-amber-600">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      <span>正在获取内容，完成后按钮会自动亮起…</span>
                    </div>
                  )}

                  {isFailed && asset.userMessage && (
                    <p className="text-[11px] text-red-600 bg-red-50 border border-red-100 rounded-lg px-2.5 py-1.5 leading-relaxed">
                      {asset.userMessage}
                    </p>
                  )}

                  {isReady && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => void handleProcessAsset(asset)}
                        disabled={processingAssetId === asset.assetId}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white rounded-lg text-[10px] font-bold disabled:opacity-50 cursor-pointer"
                      >
                        {processingAssetId === asset.assetId ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Play className="w-3 h-3 fill-current" />
                        )}
                        {asset.kind === 'transcript' ? '直接提纯学习' : '转写并提纯'}
                      </button>
                      {asset.hasFile && asset.downloadUrl && (
                        <a
                          href={resolveMediaDownloadUrl(asset)}
                          download={asset.title}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-[10px] font-bold"
                        >
                          <Download className="w-3 h-3" />
                          下载文件
                        </a>
                      )}
                      <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600 ml-auto">
                        <CheckCircle2 className="w-3 h-3" />
                        可复用
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 区块 3：折叠的管理员高级兼容模式（3A） */}
      <div className="border-t border-gray-200 pt-2">
        <button
          type="button"
          onClick={() => setShowAdminCompat((v) => !v)}
          className="inline-flex items-center gap-1 text-[10px] font-bold text-gray-400 hover:text-gray-600 cursor-pointer"
        >
          {showAdminCompat ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          管理员高级兼容模式（可选：SSH 隧道 / Cookie 配置）
        </button>
        {showAdminCompat && (
          <div className="mt-2">
            <YoutubePreflightPanel onOpenGuide={() => setGuideOpen(true)} />
          </div>
        )}
      </div>

      <YoutubeSetupGuideModal isOpen={guideOpen} onClose={() => setGuideOpen(false)} />
    </div>
  );
}
