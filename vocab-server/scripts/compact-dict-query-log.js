#!/usr/bin/env node
/**
 * dict_query_log 安全只读评估与分批瘦身工具
 *
 * 默认仅 --dry-run 只读评估，绝不修改数据库。
 *
 * 用法示例：
 *   node vocab-server/scripts/compact-dict-query-log.js --db /var/lib/super-agent/vocab.db --dry-run
 *   node vocab-server/scripts/compact-dict-query-log.js --db /var/lib/super-agent/vocab.db --apply --backup /tmp/vocab.db.bak --vacuum
 */
const fs = require('node:fs');
const path = require('node:path');

function stripRecursiveFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const copy = { ...obj };
  delete copy.raw_markdown;
  delete copy.cambridge_raw;
  delete copy.dify_raw;
  return copy;
}

function compactResponsePayloadJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') {
    return { changed: false, beforeBytes: 0, afterBytes: 0, nextJson: rawJson };
  }
  const beforeBytes = Buffer.byteLength(rawJson, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { changed: false, beforeBytes, afterBytes: beforeBytes, nextJson: rawJson };
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.payload || typeof parsed.payload !== 'object') {
    return { changed: false, beforeBytes, afterBytes: beforeBytes, nextJson: rawJson };
  }

  let changed = false;
  const payload = { ...parsed.payload };
  if ('raw_markdown' in payload) {
    delete payload.raw_markdown;
    changed = true;
  }
  if (payload.cambridge_raw && typeof payload.cambridge_raw === 'object' && !Array.isArray(payload.cambridge_raw)) {
    const cam = payload.cambridge_raw;
    if ('raw_markdown' in cam || 'cambridge_raw' in cam || 'dify_raw' in cam) {
      payload.cambridge_raw = stripRecursiveFields(cam);
      changed = true;
    }
  }
  if (payload.dify_raw && typeof payload.dify_raw === 'object' && !Array.isArray(payload.dify_raw)) {
    const dify = payload.dify_raw;
    if ('raw_markdown' in dify || 'cambridge_raw' in dify || 'dify_raw' in dify) {
      payload.dify_raw = stripRecursiveFields(dify);
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, beforeBytes, afterBytes: beforeBytes, nextJson: rawJson };
  }

  const nextObj = { ...parsed, payload };
  const nextJson = JSON.stringify(nextObj);
  const afterBytes = Buffer.byteLength(nextJson, 'utf8');
  return {
    changed: afterBytes < beforeBytes,
    beforeBytes,
    afterBytes,
    nextJson: afterBytes < beforeBytes ? nextJson : rawJson,
  };
}

function parseArgs(argv) {
  const opts = {
    db: process.env.SUPER_AGENT_DB_PATH || process.env.VOCAB_DB_PATH || path.join(__dirname, '..', 'vocab.db'),
    apply: false,
    backup: '',
    vacuum: false,
    batchSize: 200,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) opts.db = argv[++i];
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--backup' && argv[i + 1]) opts.backup = argv[++i];
    else if (arg === '--vacuum') opts.vacuum = true;
    else if (arg === '--batch' && argv[i + 1]) opts.batchSize = Math.max(20, Math.min(2000, Number(argv[++i]) || 200));
  }
  return opts;
}

function runCli(argv = process.argv.slice(2)) {
  const Database = require('better-sqlite3');
  const opts = parseArgs(argv);
  if (!fs.existsSync(opts.db)) {
    throw new Error(`数据库文件不存在: ${opts.db}`);
  }

  if (opts.apply) {
    const backupPath = opts.backup || `${opts.db}.bak-${Date.now()}`;
    console.log(`[compact-dict-query-log] 正在创建备份: ${backupPath}`);
    fs.copyFileSync(opts.db, backupPath);
  }

  const db = new Database(opts.db, { readonly: !opts.apply });
  try {
    if (opts.apply) db.pragma('busy_timeout = 5000');

    const selectBatch = db.prepare(
      'SELECT rowid, response_payload FROM dict_query_log WHERE rowid > ? ORDER BY rowid ASC LIMIT ?'
    );
    const updateRow = opts.apply
      ? db.prepare('UPDATE dict_query_log SET response_payload = ? WHERE rowid = ?')
      : null;

    let lastRowId = 0;
    let totalRows = 0;
    let bloatedRows = 0;
    let totalBefore = 0;
    let totalAfter = 0;

    while (true) {
      const rows = selectBatch.all(lastRowId, opts.batchSize);
      if (!rows.length) break;

      const updates = [];
      for (const row of rows) {
        lastRowId = row.rowid;
        totalRows += 1;
        const result = compactResponsePayloadJson(row.response_payload);
        totalBefore += result.beforeBytes;
        totalAfter += result.afterBytes;
        if (result.changed) {
          bloatedRows += 1;
          updates.push({ rowid: row.rowid, nextJson: result.nextJson });
        }
      }

      if (opts.apply && updates.length > 0) {
        const tx = db.transaction((items) => {
          for (const item of items) updateRow.run(item.nextJson, item.rowid);
        });
        tx(updates);
      }
    }

    if (opts.apply && opts.vacuum) {
      console.log('[compact-dict-query-log] 正在执行 VACUUM 回收磁盘空间...');
      db.exec('VACUUM');
    }

    const summary = {
      mode: opts.apply ? 'apply' : 'dry-run',
      db: opts.db,
      totalRows,
      bloatedRows,
      beforeMB: Number((totalBefore / 1048576).toFixed(2)),
      afterMB: Number((totalAfter / 1048576).toFixed(2)),
      savedMB: Number(((totalBefore - totalAfter) / 1048576).toFixed(2)),
      savedRatio: totalBefore > 0 ? `${(((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1)}%` : '0.0%',
      vacuumed: Boolean(opts.apply && opts.vacuum),
    };
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  runCli();
}

module.exports = { compactResponsePayloadJson, runCli };
