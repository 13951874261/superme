const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeCambridgeWithDify, stripRecursiveDictFields } = require('../services/cambridgeDictionary');
const { compactResponsePayloadJson, runCli } = require('../scripts/compact-dict-query-log');
const { createService: createGtPushService } = require('../services/gameTheoryCasePushService');
const { createService: createAesPushService } = require('../services/aestheticsPushService');
const { resolveDifyEmbedSession } = require('../services/difyEmbedSession');

test('mergeCambridgeWithDify stops recursive payload snowballing across 5 repeated merges', () => {
  const cambridge = {
    edition: 'english-chinese-simplified',
    headword: 'leverage',
    raw_markdown: 'X'.repeat(40_000),
    phonetic: '/ˈliː.vər.ɪdʒ/',
    pos: 'verb',
    level: 'B1',
    senses: [{ part_of_speech: 'verb', definition_en: 'to use something to maximum advantage', translation_zh: '充分利用' }],
    definitions_en: ['to use something to maximum advantage'],
    translation_main: '充分利用',
    meaning_zh: '充分利用',
    example_sentences: [{ en: 'We must leverage our existing relationships to close this deal quickly.', zh: '我们必须充分利用现有关系快速促成交易。' }],
    other_meanings: [],
    idioms: [],
  };

  let acc = {
    headword: 'leverage',
    translation_main: 'Dify 释义',
    collocations: ['leverage resources'],
    synonyms: ['utilize'],
    antonyms: ['waste'],
  };

  const sizes = [];
  for (let i = 0; i < 5; i += 1) {
    acc = mergeCambridgeWithDify(cambridge, acc, { mode: 'en_zh' });
    const json = JSON.stringify(acc);
    sizes.push(json.length);
    assert.equal('raw_markdown' in acc, false);
    assert.equal('raw_markdown' in acc.cambridge_raw, false);
    assert.equal('cambridge_raw' in acc.dify_raw, false);
    assert.equal('dify_raw' in acc.dify_raw, false);
    assert.equal('raw_markdown' in acc.dify_raw, false);
  }

  assert.ok(sizes[4] < 10_000, `Expected bounded payload size < 10KB, got ${sizes[4]}`);
  assert.equal(sizes[4], sizes[1], 'Repeated merges must remain constant size');
  assert.equal(acc.cambridge_raw.senses.length, 1);
  // 首次 merge 的 dify_raw 保留 'Dify 释义'；后续重复 merge 不会把旧 cambridge_raw/dify_raw 再次嵌套进去
  assert.equal(mergeCambridgeWithDify(cambridge, { headword: 'leverage', translation_main: 'Dify 释义' }, { mode: 'en_zh' }).dify_raw.translation_main, 'Dify 释义');

  const stripped = stripRecursiveDictFields({ a: 1, raw_markdown: 'huge', cambridge_raw: {}, dify_raw: {} });
  assert.deepEqual(stripped, { a: 1 });
});

test('compactResponsePayloadJson shrinks bloated nested dict_query_log records by >90%', () => {
  const inner = { headword: 'leverage', raw_markdown: 'M'.repeat(60_000), senses: [{ translation_zh: '利用' }] };
  const bloated = {
    ok: true,
    type: 'en_zh_bidirectional',
    payload: {
      headword: 'leverage',
      translation_main: '充分利用',
      raw_markdown: 'M'.repeat(60_000),
      cambridge_raw: inner,
      dify_raw: {
        translation_main: 'Dify 释义',
        raw_markdown: 'D'.repeat(40_000),
        cambridge_raw: inner,
        dify_raw: { huge: 'Z'.repeat(40_000) },
      },
    },
  };
  const raw = JSON.stringify(bloated);
  assert.ok(raw.length > 150_000);

  const res = compactResponsePayloadJson(raw);
  assert.equal(res.changed, true);
  assert.ok(res.afterBytes < 1000, `Expected compacted size < 1KB, got ${res.afterBytes}`);
  const parsed = JSON.parse(res.nextJson);
  assert.equal(parsed.payload.translation_main, '充分利用');
  assert.equal(parsed.payload.cambridge_raw.senses[0].translation_zh, '利用');
  assert.equal(parsed.payload.dify_raw.translation_main, 'Dify 释义');
});

test('gameTheoryCasePushService and aestheticsPushService return fallback within syncBudgetMs and dedupe inflight', async () => {
  let gtCalls = 0;
  const gtSvc = createGtPushService({
    db: { prepare: () => ({ run() {}, get() { return undefined; }, all() { return []; } }) },
    apiKey: 'app-test',
    baseUrl: 'http://127.0.0.1:1',
    syncBudgetMs: 120,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      gtCalls += 1;
      opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      setTimeout(() => reject(new Error('slow')), 5000).unref?.();
    }),
  });

  const t0 = Date.now();
  const [gt1, gt2] = await Promise.all([
    gtSvc.getCasePush({ userId: 'u1', env: 'corp_clash' }),
    gtSvc.getCasePush({ userId: 'u1', env: 'corp_clash' }),
  ]);
  const gtElapsed = Date.now() - t0;
  assert.ok(gtElapsed < 1000, `Expected gt push fallback fast, got ${gtElapsed}ms`);
  assert.equal(gtCalls, 1, 'Concurrent gt push requests must share inflight promise');
  assert.equal(gt1.source, 'fallback');
  assert.equal(gt1.warming, true);
  assert.equal(gt2.source, 'fallback');

  let aesCalls = 0;
  const saved = [];
  const aesSvc = createAesPushService({
    db: {
      prepare: (sql) => {
        if (/SELECT/i.test(sql)) return { all: () => [] };
        if (/INSERT/i.test(sql)) return { run: (...args) => saved.push(args) };
        return { run() {}, get() { return undefined; }, all() { return []; } };
      },
    },
    apiKey: 'app-test',
    baseUrl: 'http://127.0.0.1:1',
    syncBudgetMs: 120,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      aesCalls += 1;
      opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      setTimeout(() => reject(new Error('slow')), 5000).unref?.();
    }),
  });

  const t1 = Date.now();
  const [aes1, aes2] = await Promise.all([
    aesSvc.getDailyPush({ userId: 'u1' }),
    aesSvc.getDailyPush({ userId: 'u1' }),
  ]);
  const aesElapsed = Date.now() - t1;
  assert.ok(aesElapsed < 1000, `Expected aes push fallback fast, got ${aesElapsed}ms`);
  assert.equal(aesCalls, 1, 'Concurrent aesthetics push requests must share inflight promise');
  assert.equal(aes1.source, 'fallback');
  assert.equal(aes1.warming, true);
  assert.equal(aes2.source, 'fallback');
  assert.ok(saved.length >= 1);
});

test('difyEmbedSession returns reason timeout when upstream aborts on budget', async () => {
  const result = await resolveDifyEmbedSession({
    userId: 'test1',
    webBaseUrl: 'https://dify.example',
    appCode: 'code-1',
    budgetMs: 150,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => {
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  assert.equal(result.conversationId, null);
  assert.equal(result.forceNew, true);
  assert.equal(result.reason, 'timeout');
});

test('source contracts for Batch 2 fixes: indexes, busy_timeout, lag monitor, write-governance compat, UI fixes', () => {
  const root = path.join(__dirname, '..', '..');
  const serverSrc = fs.readFileSync(path.join(root, 'vocab-server/server.js'), 'utf8');
  assert.match(serverSrc, /db\.pragma\('busy_timeout = 5000'\)/);
  assert.match(serverSrc, /idx_dict_log_word_success/);
  assert.match(serverSrc, /idx_dict_log_created_at/);
  assert.match(serverSrc, /Event loop lag detected/);
  assert.match(serverSrc, /function compactDictResultForStorage/);
  assert.match(serverSrc, /function parsePlainTextWritingResult/);
  assert.match(serverSrc, /\[公文容灾\] 上游输出未通过规范校验:/);

  const entSrc = fs.readFileSync(path.join(root, 'src/components/modules/EntertainmentModule.tsx'), 'utf8');
  assert.match(entSrc, /dailyPushLoading \? \([\s\S]*?正在加载今日审美场景/);

  const flawSrc = fs.readFileSync(path.join(root, 'src/components/modules/DailyErrorVocabularyModule.tsx'), 'utf8');
  assert.doesNotMatch(flawSrc, /toast:\s*true/);
  assert.match(flawSrc, /const startedAt = Date\.now\(\);/);
  assert.match(flawSrc, /withDailyPackRace\(work, Math\.max\(0, deadline - Date\.now\(\)\)\)/);

  const writeSrc = fs.readFileSync(path.join(root, 'src/components/modules/english/tabs/WriteTab.tsx'), 'utf8');
  assert.match(writeSrc, /const \[reviewError, setReviewError\] = useState<string \| null>\(null\)/);
  assert.doesNotMatch(writeSrc, /审阅失败，请检查网络后重试/);

  const vocabApiSrc = fs.readFileSync(path.join(root, 'src/services/vocabAPI.ts'), 'utf8');
  assert.match(vocabApiSrc, /export async function queryDictionary\(params: DictQueryParams, signal\?: AbortSignal\)/);
  assert.match(vocabApiSrc, /signal\?\.addEventListener\('abort', onAbort/);

  const tmp = path.join(os.tmpdir(), `compact-test-${Date.now()}.db`);
  assert.throws(() => runCli(['--db', tmp, '--dry-run']), /数据库文件不存在/);
});
