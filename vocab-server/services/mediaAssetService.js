const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MEDIA_ASSETS_ROOT = path.join(__dirname, '../private/media_assets');
const ASSET_TTL_MS = 24 * 60 * 60 * 1000;
const USER_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GB

function initMediaAssetsTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS media_assets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_url TEXT DEFAULT '',
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      file_path TEXT DEFAULT '',
      transcript_text TEXT DEFAULT '',
      mime_type TEXT DEFAULT '',
      size_bytes INTEGER DEFAULT 0,
      duration_sec INTEGER DEFAULT 0,
      error_code TEXT DEFAULT '',
      user_message TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `).run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_media_assets_user_created ON media_assets(user_id, created_at DESC)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_media_assets_expires ON media_assets(expires_at)').run();
}

function sanitizeUserSegment(userId) {
  const clean = String(userId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    const err = new Error('非法用户标识');
    err.statusCode = 400;
    throw err;
  }
  return clean;
}

function sanitizeAssetFileName(rawName, fallback = 'asset.bin') {
  const base = path.basename(String(rawName || fallback));
  const cleaned = base.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').replace(/^\.+/, '');
  return cleaned || fallback;
}

function ensureUserAssetDir(userId, assetsRoot = MEDIA_ASSETS_ROOT) {
  const rootResolved = path.resolve(assetsRoot);
  const userDir = path.resolve(rootResolved, sanitizeUserSegment(userId));
  if (!userDir.startsWith(rootResolved + path.sep)) {
    const err = new Error('非法资源目录');
    err.statusCode = 400;
    throw err;
  }
  fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
  return userDir;
}

function isSafeAssetPath(filePath, userId, assetsRoot = MEDIA_ASSETS_ROOT) {
  if (!filePath || typeof filePath !== 'string') return false;
  let userDir;
  try {
    const rootResolved = path.resolve(assetsRoot);
    userDir = path.resolve(rootResolved, sanitizeUserSegment(userId));
  } catch {
    return false;
  }
  const target = path.resolve(filePath);
  return target.startsWith(userDir + path.sep);
}

function generateAssetId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `asset_${datePart}_${crypto.randomBytes(6).toString('hex')}`;
}

function createMediaAsset(db, record) {
  const now = Date.now();
  const id = record.id || generateAssetId();
  const userId = String(record.userId || record.user_id || '').trim();
  if (!userId) {
    const err = new Error('缺少 userId');
    err.statusCode = 400;
    throw err;
  }
  const row = {
    id,
    user_id: userId,
    source_type: String(record.sourceType || record.source_type || 'local_upload'),
    source_url: String(record.sourceUrl || record.source_url || ''),
    title: String(record.title || '未命名媒体').slice(0, 200),
    kind: String(record.kind || 'audio'),
    status: String(record.status || 'pending'),
    file_path: String(record.filePath || record.file_path || ''),
    transcript_text: String(record.transcriptText || record.transcript_text || ''),
    mime_type: String(record.mimeType || record.mime_type || ''),
    size_bytes: Math.max(0, Number(record.sizeBytes ?? record.size_bytes ?? 0) || 0),
    duration_sec: Math.max(0, Number(record.durationSec ?? record.duration_sec ?? 0) || 0),
    error_code: String(record.errorCode || record.error_code || ''),
    user_message: String(record.userMessage || record.user_message || ''),
    created_at: Number(record.createdAt ?? now),
    updated_at: Number(record.updatedAt ?? now),
    expires_at: Number(record.expiresAt ?? (now + ASSET_TTL_MS)),
  };

  db.prepare(`
    INSERT INTO media_assets (
      id, user_id, source_type, source_url, title, kind, status,
      file_path, transcript_text, mime_type, size_bytes, duration_sec,
      error_code, user_message, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.user_id, row.source_type, row.source_url, row.title, row.kind, row.status,
    row.file_path, row.transcript_text, row.mime_type, row.size_bytes, row.duration_sec,
    row.error_code, row.user_message, row.created_at, row.updated_at, row.expires_at,
  );
  return row;
}

const PATCH_FIELD_MAP = {
  sourceType: 'source_type',
  source_type: 'source_type',
  sourceUrl: 'source_url',
  source_url: 'source_url',
  title: 'title',
  kind: 'kind',
  status: 'status',
  filePath: 'file_path',
  file_path: 'file_path',
  transcriptText: 'transcript_text',
  transcript_text: 'transcript_text',
  mimeType: 'mime_type',
  mime_type: 'mime_type',
  sizeBytes: 'size_bytes',
  size_bytes: 'size_bytes',
  durationSec: 'duration_sec',
  duration_sec: 'duration_sec',
  errorCode: 'error_code',
  error_code: 'error_code',
  userMessage: 'user_message',
  user_message: 'user_message',
  expiresAt: 'expires_at',
  expires_at: 'expires_at',
};

function updateMediaAsset(db, assetId, userId, patch = {}) {
  const sets = [];
  const params = [];
  const seen = new Set();
  for (const [k, v] of Object.entries(patch)) {
    const col = PATCH_FIELD_MAP[k];
    if (!col || seen.has(col)) continue;
    seen.add(col);
    sets.push(`${col} = ?`);
    params.push(col === 'title' ? String(v || '').slice(0, 200) : v);
  }
  sets.push('updated_at = ?');
  params.push(Date.now());
  params.push(String(assetId || ''), String(userId || ''));
  const result = db.prepare(`UPDATE media_assets SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);
  if (!result || result.changes === 0) return null;
  return getMediaAsset(db, assetId, userId);
}

function getMediaAsset(db, assetId, userId) {
  return db.prepare('SELECT * FROM media_assets WHERE id = ? AND user_id = ?').get(String(assetId || ''), String(userId || '')) || null;
}

function listMediaAssets(db, userId, { limit = 30 } = {}) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 30));
  return db.prepare(`
    SELECT * FROM media_assets
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(String(userId || ''), lim);
}

function getUserTotalBytes(db, userId) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(size_bytes), 0) AS total
    FROM media_assets
    WHERE user_id = ? AND status != 'expired'
  `).get(String(userId || ''));
  return Number(row?.total || 0);
}

function removePhysicalFileIfSafe(row, assetsRoot = MEDIA_ASSETS_ROOT) {
  let freedBytes = 0;
  if (row?.file_path && isSafeAssetPath(row.file_path, row.user_id, assetsRoot)) {
    try {
      if (fs.existsSync(row.file_path)) {
        const st = fs.statSync(row.file_path);
        freedBytes = st.size || 0;
        fs.unlinkSync(row.file_path);
      }
    } catch {
      // ignore unlink errors during cleanup
    }
  }
  return freedBytes;
}

function deleteMediaAsset(db, assetId, userId, { assetsRoot = MEDIA_ASSETS_ROOT } = {}) {
  const row = getMediaAsset(db, assetId, userId);
  if (!row) return false;
  removePhysicalFileIfSafe(row, assetsRoot);
  db.prepare('DELETE FROM media_assets WHERE id = ? AND user_id = ?').run(row.id, row.user_id);
  return true;
}

function cleanupExpiredMediaAssets(db, { now = Date.now(), assetsRoot = MEDIA_ASSETS_ROOT } = {}) {
  const expired = db.prepare('SELECT * FROM media_assets WHERE expires_at <= ?').all(Number(now));
  let removedCount = 0;
  let freedBytes = 0;
  for (const row of expired) {
    freedBytes += removePhysicalFileIfSafe(row, assetsRoot);
    db.prepare('DELETE FROM media_assets WHERE id = ? AND user_id = ?').run(row.id, row.user_id);
    removedCount += 1;
  }
  return { removedCount, freedBytes };
}

function toPublicMediaAsset(row) {
  if (!row) return null;
  const hasFile = Boolean(row.file_path);
  const transcriptText = String(row.transcript_text || '');
  return {
    assetId: row.id,
    userId: row.user_id,
    sourceType: row.source_type,
    sourceUrl: row.source_url || '',
    title: row.title,
    kind: row.kind,
    status: row.status,
    hasFile,
    downloadUrl: hasFile ? `/api/media/assets/${encodeURIComponent(row.id)}/download` : '',
    mimeType: row.mime_type || '',
    sizeBytes: Number(row.size_bytes || 0),
    durationSec: Number(row.duration_sec || 0),
    transcriptLength: transcriptText.length,
    transcriptPreview: transcriptText ? transcriptText.slice(0, 240) : '',
    errorCode: row.error_code || '',
    userMessage: row.user_message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

module.exports = {
  MEDIA_ASSETS_ROOT,
  ASSET_TTL_MS,
  USER_QUOTA_BYTES,
  initMediaAssetsTable,
  sanitizeAssetFileName,
  ensureUserAssetDir,
  isSafeAssetPath,
  generateAssetId,
  createMediaAsset,
  updateMediaAsset,
  getMediaAsset,
  listMediaAssets,
  getUserTotalBytes,
  deleteMediaAsset,
  cleanupExpiredMediaAssets,
  toPublicMediaAsset,
};
