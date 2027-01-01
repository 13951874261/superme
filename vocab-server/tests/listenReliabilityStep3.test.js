process.env.NODE_ENV = 'test';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dailyListen = require('../services/dailyListenPreGenerateService');
const dailyPackService = require('../services/dailyPackService');
const listenPrefsService = require('../services/listenPrefsService');

function openDatabase(filePath) {
  try {
    const Database = require('better-sqlite3');
    return new Database(filePath);
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(filePath);
  }
}

function openDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-step3-'));
  const db = openDatabase(path.join(dir, 't.db'));
  dailyPackService.initDailyPackTables(db);
  dailyListen.initDailyListenTables(db);
  listenPrefsService.initListenPrefsTable(db);
  return { db, dir };
}

function cleanupUserFiles(userId) {
  for (const root of [dailyListen.ARTICLE_ROOT, dailyListen.AUDIO_ROOT]) {
    const dir = path.join(root, userId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function comboParts(userId, overrides = {}) {
  return dailyListen.comboKeyParts({
    userId,
    packDate: dailyPackService.getPackDate(),
    theme: '商务谈判：让步与施压',
    genre: 'meeting',
    cefrLevel: 'B1',
    duration: 1,
    historyExclude: '',
    userFlaws: '',
    userCurrentProfile: '',
    ...overrides,
  });
}

function insertExtracted(db, parts, article) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO daily_extracted_articles (
      id, user_id, quota_date, theme, genre, cefr_level, article,
      words_json, phrases_json, sentences_json, duration, input_signature, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?)
  `).run(
    `ex-${parts.userId}-${parts.genre}-${parts.cefrLevel}-${parts.duration}`,
    parts.userId,
    parts.packDate,
    parts.theme,
    parts.genre,
    parts.cefrLevel,
    article,
    String(parts.duration),
    parts.inputSignature || '',
    now,
    now,
  );
}

async function testNoAutoSyncLoopAfterAudioFailed() {
  const { db, dir } = openDb();
  const userId = 'qa-step3-no-loop';
  cleanupUserFiles(userId);
  let synthCalls = 0;
  dailyListen.setGenerators({
    synthesizeAudioFile: async () => {
      synthCalls += 1;
      throw new Error('upstream_502');
    },
  });
  try {
    const parts = comboParts(userId);
    const body = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    insertExtracted(db, parts, body);
    dailyListen.upsertArticle(db, parts, { status: 'ready', source: 'auto-sync', body_text: body });
    dailyListen.upsertAudio(db, parts, { status: 'failed', source: 'auto-sync', error_message: 'upstream_502' });

    const kick = dailyListen.startListenSyncFromLongArticleIfNeeded(db, {
      userId,
      theme: parts.theme,
      genre: parts.genre,
      cefrLevel: parts.cefrLevel,
      duration: parts.duration,
      date: parts.packDate,
    });
    assert.strictEqual(kick.started, false, 'audioStatus=failed 时不得重复触发 auto-sync 死循环');
    assert.strictEqual(kick.combo.status, 'partial');
    assert.strictEqual(kick.combo.audioStatus, 'failed');
    assert.strictEqual(kick.combo.audioError, 'upstream_502');
    assert.strictEqual(synthCalls, 0);
  } finally {
    db.close();
    cleanupUserFiles(userId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testStaleGeneratingTurnsFailed() {
  const prev = process.env.LISTEN_STALE_GENERATING_MS;
  process.env.LISTEN_STALE_GENERATING_MS = '1000';
  const { db, dir } = openDb();
  const userId = 'qa-step3-stale';
  cleanupUserFiles(userId);
  try {
    const parts = comboParts(userId);
    const body = Array.from({ length: 50 }, (_, i) => `stale${i}`).join(' ');
    dailyListen.upsertArticle(db, parts, { status: 'ready', source: 'cron', body_text: body });
    dailyListen.upsertAudio(db, parts, { status: 'generating', source: 'cron' });
    db.prepare(`UPDATE daily_listen_audios SET updated_at = ? WHERE user_id = ?`).run(Date.now() - 10_000, userId);

    const combo = dailyListen.getPregeneratedCombo(db, {
      userId,
      theme: parts.theme,
      genre: parts.genre,
      cefrLevel: parts.cefrLevel,
      duration: parts.duration,
      date: parts.packDate,
    });
    assert.strictEqual(combo.status, 'partial');
    assert.strictEqual(combo.audioStatus, 'failed');
    assert.strictEqual(combo.audioError, 'generation_timeout_stale');
  } finally {
    if (prev === undefined) delete process.env.LISTEN_STALE_GENERATING_MS;
    else process.env.LISTEN_STALE_GENERATING_MS = prev;
    db.close();
    cleanupUserFiles(userId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testAudioSynthHardTimeout() {
  const prev = process.env.LISTEN_AUDIO_TIMEOUT_MS;
  process.env.LISTEN_AUDIO_TIMEOUT_MS = '80';
  const { db, dir } = openDb();
  const userId = 'qa-step3-timeout';
  cleanupUserFiles(userId);
  dailyListen.setGenerators({
    synthesizeAudioFile: async () => new Promise(() => { /* intentionally hang */ }),
  });
  try {
    const parts = comboParts(userId);
    const body = Array.from({ length: 50 }, (_, i) => `hang${i}`).join(' ');
    dailyListen.upsertArticle(db, parts, { status: 'ready', source: 'cron', body_text: body });

    await assert.rejects(
      () => dailyListen.generateOneCombo(db, {
        userId,
        theme: parts.theme,
        genre: parts.genre,
        cefrLevel: parts.cefrLevel,
        duration: parts.duration,
        packDate: parts.packDate,
      }, { source: 'backfill', only: 'audio' }),
      /timeout/i,
    );
    const row = dailyListen.getAudioRow(db, parts);
    assert.strictEqual(row.status, 'failed');
    assert.match(String(row.error_message || ''), /synthesizeAudioFile timeout/i);
  } finally {
    if (prev === undefined) delete process.env.LISTEN_AUDIO_TIMEOUT_MS;
    else process.env.LISTEN_AUDIO_TIMEOUT_MS = prev;
    db.close();
    cleanupUserFiles(userId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testThinkOnlyArticleRetriesOnce() {
  const { db, dir } = openDb();
  const userId = 'qa-step3-retry';
  cleanupUserFiles(userId);
  const validBody = Array.from({ length: 60 }, (_, i) => `business${i}`).join(' ');
  let calls = 0;
  dailyListen.setGenerators({
    generateLongScript: async () => {
      calls += 1;
      if (calls === 1) return '<think>internal reasoning only</think>';
      if (calls === 2) return validBody;
      return '<think>still thinking only</think>';
    },
    extractVocabFromArticle: null,
  });
  try {
    // Case 1: 第一次 think_only，第二次合格 -> 成功落库 ready
    const partsOk = comboParts(userId, { genre: 'reading', cefrLevel: 'C1' });
    const res = await dailyListen.generateOneCombo(db, {
      userId,
      theme: partsOk.theme,
      genre: partsOk.genre,
      cefrLevel: partsOk.cefrLevel,
      duration: partsOk.duration,
      packDate: partsOk.packDate,
    }, { source: 'cron', only: 'article' });
    assert.strictEqual(calls, 2);
    assert.strictEqual(res.articleStatus, 'ready');

    // Case 2: 连续两次 think_only -> 仍拒绝写入并抛出 think_only_article
    const partsFail = comboParts(userId, { genre: 'news', cefrLevel: 'C1' });
    const beforeCalls = calls;
    await assert.rejects(
      () => dailyListen.generateOneCombo(db, {
        userId,
        theme: partsFail.theme,
        genre: partsFail.genre,
        cefrLevel: partsFail.cefrLevel,
        duration: partsFail.duration,
        packDate: partsFail.packDate,
      }, { source: 'cron', only: 'article' }),
      /think_only_article/,
    );
    assert.strictEqual(calls - beforeCalls, 2);
    const failedRow = dailyListen.getArticleRow(db, partsFail);
    assert.strictEqual(failedRow.status, 'failed');
  } finally {
    db.close();
    cleanupUserFiles(userId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await testNoAutoSyncLoopAfterAudioFailed();
  console.log('PASS failed 状态不再重复触发 auto-sync');
  await testStaleGeneratingTurnsFailed();
  console.log('PASS stale generating 自动降级为 failed');
  await testAudioSynthHardTimeout();
  console.log('PASS synthesizeAudioFile 硬超时熔断');
  await testThinkOnlyArticleRetriesOnce();
  console.log('PASS think_only_article 有限重试 1 次且不降质量门槛');
  console.log('\nlistenReliabilityStep3.test.js 全部通过');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
