'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  ensureTermGlossTable,
  normalizeTermKey,
  cleanMeaningText,
  extractMeaningsFromItems,
  readGlossCacheBatch,
  upsertGlossCacheBatch,
  resolveBatchGloss,
} = require('../services/termGlossService');

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  ensureTermGlossTable(db);
  db.exec(`
    CREATE TABLE vocabulary (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      word TEXT NOT NULL,
      payload TEXT,
      added_at INTEGER NOT NULL
    );
    CREATE TABLE dict_query_log (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      word TEXT,
      dict_type TEXT,
      is_success INTEGER,
      response_payload TEXT,
      created_at INTEGER
    );
  `);
  return db;
}

test('extractMeaningsFromItems: 兼容多字段并过滤占位符', () => {
  const out = extractMeaningsFromItems([
    { word: 'leverage', meaning: '杠杆；筹码', phonetic: '/ˈliːvərɪdʒ/' },
    { phrase: 'contract repudiation', meaning_zh: '违约拒履' },
    { sentence: 'We remain far apart.', payload: { translation_main: '我们仍存在较大分歧。' } },
    { word: 'placeholder', meaning: '释义查询中…' },
    { word: 'placeholder2', meaning: '目标词的中文简明翻译' },
    'plain string',
  ]);

  assert.deepEqual(out['leverage'], { meaning: '杠杆；筹码', phonetic: '/ˈliːvərɪdʒ/' });
  assert.deepEqual(out['contract repudiation'], { meaning: '违约拒履' });
  assert.deepEqual(out['we remain far apart.'], { meaning: '我们仍存在较大分歧。' });
  assert.equal(out['placeholder'], undefined);
  assert.equal(out['placeholder2'], undefined);
  assert.equal(cleanMeaningText('中文释义加载中'), '');
  assert.equal(normalizeTermKey('  Contract   Repudiation '), 'contract repudiation');
});

test('readGlossCacheBatch: 公共表命中 + vocabulary/dict_query_log 严格按 user_id 隔离', () => {
  const db = createTestDb();
  upsertGlossCacheBatch(db, {
    'calibrated concessions': { meaning: '审慎让步' },
  }, 'extract');

  db.prepare(`INSERT INTO vocabulary (id, user_id, word, payload, added_at) VALUES (?, ?, ?, ?, ?)`).run(
    'v1', 'user-a', 'indemnity cap', JSON.stringify({ meaning: '赔偿上限（A私有）' }), 100
  );
  db.prepare(`INSERT INTO dict_query_log (id, user_id, word, dict_type, is_success, response_payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'd1', 'user-a', 'veto player', 'en_zh_bidirectional', 1, JSON.stringify({ payload: { translation_main: '一票否决方（A日志）' } }), 200
  );

  const hitA = readGlossCacheBatch(db, ['calibrated concessions', 'indemnity cap', 'veto player'], 'user-a');
  assert.equal(hitA['calibrated concessions']?.meaning, '审慎让步');
  assert.equal(hitA['indemnity cap']?.meaning, '赔偿上限（A私有）');
  assert.equal(hitA['veto player']?.meaning, '一票否决方（A日志）');

  const hitB = readGlossCacheBatch(db, ['calibrated concessions', 'indemnity cap', 'veto player'], 'user-b');
  assert.equal(hitB['calibrated concessions']?.meaning, '审慎让步', '公共轻释义表可命中');
  assert.equal(hitB['indemnity cap'], undefined, '不得跨账号读取 vocabulary');
  assert.equal(hitB['veto player'], undefined, '不得跨账号读取 dict_query_log');
});

test('resolveBatchGloss: 剥离 <think> 批译落库，二次调用 0 次 LLM，上游失败不抛崩', async () => {
  const db = createTestDb();
  let llmCalls = 0;

  const mockLlm = async () => {
    llmCalls += 1;
    return {
      choices: [{
        message: {
          content: '<think>reasoning...</think>{"0":{"meaning":"违约拒履","phonetic":""},"1":{"meaning":"退场底线","phonetic":""}}',
        },
      }],
    };
  };

  const r1 = await resolveBatchGloss(db, {
    terms: ['contract repudiation', 'walk-away threshold'],
    userId: 'user-a',
    contextHint: '商务谈判：让步与施压',
    chatCompletionsImpl: mockLlm,
  });
  assert.equal(llmCalls, 1);
  assert.equal(r1.cacheHitCount, 0);
  assert.equal(r1.llmFilledCount, 2);
  assert.equal(r1.meanings['contract repudiation']?.meaning, '违约拒履');
  assert.equal(r1.meanings['walk-away threshold']?.meaning, '退场底线');
  assert.deepEqual(r1.missingKeys, []);

  // 二次调用应全部命中 term_gloss_cache，不再调用 LLM
  const r2 = await resolveBatchGloss(db, {
    terms: ['contract repudiation', 'walk-away threshold'],
    userId: 'user-b',
    chatCompletionsImpl: mockLlm,
  });
  assert.equal(llmCalls, 1);
  assert.equal(r2.cacheHitCount, 2);
  assert.equal(r2.llmFilledCount, 0);

  // 上游异常时优雅降级，不抛异常
  const r3 = await resolveBatchGloss(db, {
    terms: ['unseen executive term'],
    userId: 'user-a',
    chatCompletionsImpl: async () => { throw new Error('upstream 429'); },
  });
  assert.equal(r3.llmFilledCount, 0);
  assert.deepEqual(r3.missingKeys, ['unseen executive term']);
});

test('server.js 源码契约: 注册 batch-gloss 与 L1 meanings 透传', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  assert.match(serverSrc, /termGlossService\.ensureTermGlossTable\(db\)/);
  const routeStart = serverSrc.indexOf("app.post('/api/vocab/batch-gloss'");
  assert.ok(routeStart >= 0, '必须注册 POST /api/vocab/batch-gloss');
  const routeBlock = serverSrc.slice(routeStart, routeStart + 900);
  assert.match(routeBlock, /requireVocabUserId\(req,\s*res\)/);
  assert.match(routeBlock, /termGlossService\.resolveBatchGloss/);

  const matStart = serverSrc.indexOf("app.post('/api/material/process-and-extract'");
  assert.ok(matStart >= 0);
  const matBlock = serverSrc.slice(matStart, serverSrc.indexOf("app.post('/api/english/clear-today'", matStart));
  assert.match(matBlock, /extractMeaningsFromItems/);
  assert.match(matBlock, /meanings:\s*finalMeanings/);

  const getStart = serverSrc.indexOf('const handleGetDailyExtractArticle =');
  assert.ok(getStart >= 0);
  const getBlock = serverSrc.slice(getStart, serverSrc.indexOf("app.get('/api/english/daily-extract/article'", getStart));
  assert.match(getBlock, /readGlossCacheBatch/);
  assert.match(getBlock, /meanings:\s*cachedMeanings/);

  const dailyStart = serverSrc.indexOf('const finalPayload = {', serverSrc.indexOf('async function runDailyExtractAsync'));
  assert.ok(dailyStart >= 0);
  const dailyBlock = serverSrc.slice(dailyStart - 1200, dailyStart + 900);
  assert.match(dailyBlock, /meanings:\s*finalExtractMeanings/);
});
