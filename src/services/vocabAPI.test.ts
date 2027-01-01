import assert from 'node:assert/strict';
import test from 'node:test';
import { getReviewPage, getVocabPage, getAllWords, getVocabByWord, lookupVocabWords, getMemoryAids, enrichMemory } from './vocabAPI';

const host = globalThis as typeof globalThis & { window: Window & typeof globalThis };
host.window = globalThis as unknown as Window & typeof globalThis;

const lsStore: Record<string, string> = { super_agent_user_id: 'test-user' };
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => lsStore[k] ?? null,
    setItem: (k: string, v: string) => { lsStore[k] = v; },
    removeItem: (k: string) => { delete lsStore[k]; },
  },
  configurable: true,
});

test('分页请求携带分区与 offset，避免不同分区重复首批数据', async () => {
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ items: [], hasMore: false }), { status: 200 });
  };

  try {
    await (getVocabPage as any)('general', 50, 100);
    await (getReviewPage as any)('business', 50, 100);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(urls[0], '/api/vocab/list?light=1&category=general&limit=100&offset=50&userId=test-user');
  assert.equal(urls[1], '/api/vocab/review?light=1&category=business&limit=50&offset=100&userId=test-user');
});

test('getAllWords 强制带 limit 分页且禁止全量裸请求', async () => {
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ items: [{ id: '1', word: 'test' }], hasMore: false }), { status: 200 });
  };

  try {
    const res1 = await getAllWords();
    const res2 = await getAllWords({ limit: 20 });
    assert.equal(res1.length, 1);
    assert.equal(res2.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(urls[0], '/api/vocab/list?light=1&limit=50&userId=test-user');
  assert.equal(urls[1], '/api/vocab/list?light=1&limit=20&userId=test-user');
});

test('getVocabByWord 按词点查构造单条轻量请求', async () => {
  const urls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ items: [{ id: '99', word: 'strategy' }], hasMore: false }), { status: 200 });
  };

  try {
    const res = await getVocabByWord('strategy');
    assert.equal(res?.word, 'strategy');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(urls[0], '/api/vocab/list?light=1&limit=1&word=strategy&userId=test-user');
});

test('lookupVocabWords 发起 POST /lookup 批量检索', async () => {
  const calls: { url: string; method?: string; body?: any }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ items: [{ id: '1', word: 'apple' }] }), { status: 200 });
  };

  try {
    const res = await lookupVocabWords(['apple', 'banana']);
    assert.equal(res.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls[0].url, '/api/vocab/lookup');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { words: ['apple', 'banana'], userId: 'test-user' });
});

test('buildVocabPayloadFromDict 写入 {en,zh} 例句且不带 senses', async () => {
  const { buildVocabPayloadFromDict, vocabSyncFingerprint } = await import('./vocabAPI');
  const payload = buildVocabPayloadFromDict(
    {
      translation_main: '虫子',
      phonetic: '/bʌɡ/',
      pos: 'noun',
      senses: [{ definition_en: 'an insect', translation_zh: '昆虫', examples: [{ en: 'a bug', zh: '一只虫子' }] }],
      example_sentences: [{ en: 'There is a bug in the code.', zh: '代码里有个 bug。' }],
    },
    null,
    {
      word: 'bug',
      source: 'test',
      examplesOverride: [
        { en: 'edited en', zh: '编辑后的中文' },
        { en: 'second', zh: '' },
      ],
    }
  );

  assert.equal(payload.word, 'bug');
  assert.equal(payload.meaning, '虫子');
  assert.equal(payload.senses, undefined);
  assert.deepEqual(payload.examples, [
    { en: 'edited en', zh: '编辑后的中文' },
    { en: 'second', zh: '' },
  ]);
  assert.deepEqual(payload.example_sentences, payload.examples);

  const preserved = buildVocabPayloadFromDict(
    { translation_main: '虫子', synonyms: ['insect'] },
    { examples: [{ en: 'keep me', zh: '保留' }], meaning: '旧义' },
    { word: 'bug', preserveExamples: true }
  );
  assert.deepEqual(preserved.examples, [{ en: 'keep me', zh: '保留' }]);
  assert.equal(preserved.meaning, '旧义');
  assert.equal(preserved.translation_main, '旧义');
  assert.equal(preserved.meaning_zh, '旧义');
  assert.ok(Array.isArray(preserved.synonyms));

  const fp1 = vocabSyncFingerprint(payload);
  const fp2 = vocabSyncFingerprint({ ...payload, examples: [{ en: 'changed', zh: '' }] });
  assert.notEqual(fp1, fp2);
});

test('buildDictDisplayPayloadFromVocab 将生词本字段映射为词典展示结构', async () => {
  const { buildDictDisplayPayloadFromVocab } = await import('./vocabAPI');
  const display = buildDictDisplayPayloadFromVocab('voila', {
    meaning: '瞧；好了',
    phonetic: '/vwaːˈlɑː/',
    partOfSpeech: 'interjection',
    examples: [{ en: 'The host said voila after the demonstration was complete enough to share.', zh: '演示完后主持人说瞧。' }],
    synonyms: ['behold'],
    antonyms: [],
    collocations: ['voila moment'],
  });
  assert.equal(display.headword, 'voila');
  assert.equal(display.translation_main, '瞧；好了');
  assert.equal(display.phonetic, '/vwaːˈlɑː/');
  assert.equal(display.pos, 'interjection');
  assert.equal(display.example_sentences.length, 1);
  assert.deepEqual(display.synonyms, ['behold']);
});

test('needsReviewPayloadHydrate：light 或空 payload 需补全；已有完整 payload 则否', async () => {
  const { needsReviewPayloadHydrate } = await import('./vocabAPI');
  assert.equal(needsReviewPayloadHydrate(null), false);
  assert.equal(needsReviewPayloadHydrate({ id: '1', word: 'a', _light: true, payload: {} } as any), true);
  assert.equal(needsReviewPayloadHydrate({ id: '1', word: 'a', payload: {} } as any), true);
  assert.equal(
    needsReviewPayloadHydrate({
      id: '1',
      word: 'voila',
      payload: { meaning: '瞧', phonetic: '/x/' },
    } as any),
    false,
  );
});

test('词典词条匹配兼容英美拼写，但拒绝无关词条', async () => {
  const { dictionaryHeadwordMatchesQuery } = await import('./vocabAPI');
  assert.equal(dictionaryHeadwordMatchesQuery({ headword: 'operationalisation' }, 'operationalization'), true);
  assert.equal(dictionaryHeadwordMatchesQuery({ headword: 'Operationalization' }, 'operationalization'), true);
  assert.equal(dictionaryHeadwordMatchesQuery({ headword: 'operation' }, 'operationalization'), false);
});

test('词典首个空壳响应即使未标记后台增强，也自动轮询到完整释义', async () => {
  const { queryDictionaryWithEnrichmentPoll } = await import('./vocabAPI');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const result = calls === 1
      ? { ok: true, type: 'en_zh_bidirectional', payload: { headword: 'operationalization' } }
      : { ok: true, type: 'en_zh_bidirectional', payload: { headword: 'operationalization', translation_main: '操作化' } };
    return new Response(JSON.stringify(result), { status: 200 });
  };

  try {
    const result = await queryDictionaryWithEnrichmentPoll(
      { word: 'operationalization', dictType: 'en_zh_bidirectional' },
      { maxAttempts: 1, intervalMs: 0 },
    );
    assert.equal(calls, 2);
    assert.equal((result.payload as any)?.translation_main, '操作化');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('词典默认轮询覆盖后台增强的 180 秒超时窗口', async () => {
  const { queryDictionaryWithEnrichmentPoll } = await import('./vocabAPI');
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const payload = calls < 61
      ? { headword: 'observability' }
      : { headword: 'observability', translation_main: '可观测性', synonyms: ['monitorability'] };
    return new Response(JSON.stringify({ ok: true, type: 'en_zh_bidirectional', backgroundEnriching: calls < 61, payload }), { status: 200 });
  };
  globalThis.setTimeout = ((callback: (...args: any[]) => void) => {
    callback();
    return 0 as any;
  }) as typeof setTimeout;

  try {
    const result = await queryDictionaryWithEnrichmentPoll({ word: 'observability', dictType: 'en_zh_bidirectional' });
    assert.equal(calls, 61);
    assert.equal((result.payload as any)?.translation_main, '可观测性');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('getMemoryAids 与 enrichMemory 必须携带 userId（query/body + x-user-id）', async () => {
  const store: Record<string, string> = { super_agent_user_id: 'test-user-memory' };
  const prev = (globalThis as any).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    },
    configurable: true,
  });

  const calls: { url: string; headerUserId: string; body?: any }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const h = new Headers(init?.headers);
    calls.push({
      url: String(input),
      headerUserId: h.get('x-user-id') || '',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify({ root_memory: 'ok' }), { status: 200 });
  };

  try {
    await getMemoryAids('word-1');
    await enrichMemory('word-1');
    assert.equal(calls[0].headerUserId, 'test-user-memory');
    assert.match(calls[0].url, /[?&]userId=test-user-memory/);
    assert.equal(calls[1].headerUserId, 'test-user-memory');
    assert.equal(calls[1].body?.userId, 'test-user-memory');
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'localStorage', { value: prev, configurable: true });
  }
});

test('dictionary_query_sync 自动补全绝不覆盖手填释义、例句与 source', async () => {
  const { buildVocabPayloadFromDict } = await import('./vocabAPI');
  const word = '[TEST-QA] 261228043252 vocabulary';
  const oldPayload = {
    translation_main: '[TEST-QA] 261228043252 持久化测试',
    source: '手动录入闪卡',
    examples: ['[TEST-QA] example'],
  };
  for (const translation_main of ['', '   ', '词汇；词汇量；词汇表']) {
    const next = buildVocabPayloadFromDict(
      {
        headword: word,
        translation_main,
        phonetic: '/vəˈkæbjəleri/',
        synonyms: ['lexicon'],
      },
      oldPayload,
      { word, source: 'dictionary_query_sync', preserveExamples: true },
    );
    assert.equal(next.translation_main, oldPayload.translation_main);
    assert.equal(next.meaning, oldPayload.translation_main);
    assert.equal(next.meaning_zh, oldPayload.translation_main);
    assert.equal(next.examples[0].en, '[TEST-QA] example');
    assert.equal(next.source, '手动录入闪卡');
    assert.equal(next.enriched_by, 'dictionary_query_sync');
    assert.equal(next.phonetic, '/vəˈkæbjəleri/');
    assert.deepEqual(next.synonyms, ['lexicon']);
  }
});

test('isManualCustomVocab 与 normalizeEditableExamples 兼容双格式例句', async () => {
  const { isManualCustomVocab, normalizeEditableExamples } = await import('./vocabAPI');
  assert.equal(isManualCustomVocab({ dict_type: 'manual_custom', payload: {} }), true);
  assert.equal(isManualCustomVocab({ dict_type: 'en_zh_bidirectional', payload: { source: '手动录入闪卡' } }), true);
  assert.equal(isManualCustomVocab({ dict_type: 'en_zh_bidirectional', payload: { source: 'Dictionary Panel' } }), false);

  assert.deepEqual(
    normalizeEditableExamples({ examples: ['Sentence A.'] }),
    [{ en: 'Sentence A.', zh: '' }],
  );
  assert.deepEqual(
    normalizeEditableExamples({ examples: [{ en: 'Sentence B.', zh: '例句 B' }] }),
    [{ en: 'Sentence B.', zh: '例句 B' }],
  );
  assert.deepEqual(
    normalizeEditableExamples({ examples: [], example_sentences: [{ en: 'Fallback.', zh: '回退' }] }),
    [{ en: 'Fallback.', zh: '回退' }],
  );
});

test('updateWordPayload 携带 mode 与 expectedUpdatedAt，遇到 409 返回 conflict 而不抛错', async () => {
  const { updateWordPayload } = await import('./vocabAPI');
  const originalFetch = globalThis.fetch;
  let capturedBody: any = null;
  globalThis.fetch = async (_input, init) => {
    capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
    return new Response(JSON.stringify({ success: false, error: 'stale_write', conflict: true, currentUpdatedAt: 200 }), { status: 409 });
  };
  try {
    const res = await updateWordPayload('w-1', { meaning: 'x' }, { mode: 'enrich_only', expectedUpdatedAt: 100 });
    assert.equal(capturedBody.mode, 'enrich_only');
    assert.equal(capturedBody.expectedUpdatedAt, 100);
    assert.equal(res.success, false);
    assert.equal(res.conflict, true);
    assert.equal(res.payload_updated_at, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('queryDictionaryWithCache 双层结果缓存（L1 内存 + L2 sessionStorage）与清理', async () => {
  const { queryDictionaryWithCache, peekDictionaryCache, clearDictionaryCache } = await import('./vocabAPI');
  const ssStore: Record<string, string> = {};
  const prevSS = (globalThis as any).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: (k: string) => ssStore[k] ?? null,
      setItem: (k: string, v: string) => { ssStore[k] = v; },
      removeItem: (k: string) => { delete ssStore[k]; },
    },
    configurable: true,
  });

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let nextResponse: any = {
    ok: true,
    type: 'en_zh_bidirectional',
    payload: { headword: 'resilience', translation_main: '韧性', phonetic: '/rɪˈzɪliəns/' },
  };
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify(nextResponse), { status: 200 });
  };

  try {
    clearDictionaryCache();
    // 1. 首次查询走网络并写入缓存
    const r1 = await queryDictionaryWithCache({ word: 'resilience', dictType: 'en_zh_bidirectional' });
    assert.equal(fetchCalls, 1);
    assert.equal((r1.payload as any)?.translation_main, '韧性');

    // 2. 二次查询直接命中 L1 内存缓存（0 次 fetch）
    const r2 = await queryDictionaryWithCache({ word: 'Resilience', dictType: 'en_zh_bidirectional' });
    assert.equal(fetchCalls, 1);
    assert.equal((r2.payload as any)?.translation_main, '韧性');

    // 3. backgroundEnriching / 失败响应不得被缓存
    nextResponse = { ok: true, type: 'en_zh_bidirectional', backgroundEnriching: true, payload: { headword: 'pending', translation_main: '临时' } };
    await queryDictionaryWithCache({ word: 'pending', dictType: 'en_zh_bidirectional' });
    assert.equal(peekDictionaryCache({ word: 'pending', dictType: 'en_zh_bidirectional' }), null);

    nextResponse = { ok: false, message: 'boom' };
    await queryDictionaryWithCache({ word: 'failedword', dictType: 'en_zh_bidirectional' });
    assert.equal(peekDictionaryCache({ word: 'failedword', dictType: 'en_zh_bidirectional' }), null);

    // 4. clearDictionaryCache 后重新查走网络
    clearDictionaryCache();
    nextResponse = { ok: true, type: 'en_zh_bidirectional', payload: { headword: 'resilience', translation_main: '复原力' } };
    const r3 = await queryDictionaryWithCache({ word: 'resilience', dictType: 'en_zh_bidirectional' });
    assert.equal((r3.payload as any)?.translation_main, '复原力');
  } finally {
    clearDictionaryCache();
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSS, configurable: true });
  }
});

test('queryDictionaryWithEnrichmentPoll 完整结果命中 L1 缓存，不误用 L2 精简摘要且不缓存 inVocabulary', async () => {
  const { queryDictionaryWithEnrichmentPoll, peekDictionaryCache, clearDictionaryCache } = await import('./vocabAPI');
  const ssStore: Record<string, string> = {};
  const prevSS = (globalThis as any).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: (k: string) => ssStore[k] ?? null,
      setItem: (k: string, v: string) => { ssStore[k] = v; },
      removeItem: (k: string) => { delete ssStore[k]; },
    },
    configurable: true,
  });

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return new Response(JSON.stringify({
        ok: true,
        type: 'en_zh_bidirectional',
        backgroundEnriching: true,
        inVocabulary: true,
        payload: { headword: 'vocabulary', translation_main: '词汇量' },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      ok: true,
      type: 'en_zh_bidirectional',
      backgroundEnriching: false,
      inVocabulary: true,
      payload: {
        headword: 'vocabulary',
        translation_main: '词汇量；全部词汇',
        phonetic: '/vəˈkæb.jə.lər.i/',
        example_sentences: [{ en: 'Build your vocabulary daily.', zh: '每天积累词汇。' }],
        synonyms: ['lexicon'],
        etymology: 'from Latin vocabularium',
      },
    }), { status: 200 });
  };

  try {
    clearDictionaryCache();
    const first = await queryDictionaryWithEnrichmentPoll(
      { word: 'vocabulary', dictType: 'en_zh_bidirectional' },
      { maxAttempts: 2, intervalMs: 0 },
    );
    assert.equal(fetchCalls, 2);
    assert.equal((first.payload as any)?.translation_main, '词汇量；全部词汇');

    // 二次同词查询（大小写不敏感）直接命中 L1 完整缓存，0 次网络请求且不带过期 inVocabulary
    const updates: any[] = [];
    const second = await queryDictionaryWithEnrichmentPoll(
      { word: 'Vocabulary', dictType: 'en_zh_bidirectional' },
      { onUpdate: (r) => updates.push(r) },
    );
    assert.equal(fetchCalls, 2);
    assert.equal(updates.length, 1);
    assert.equal(second.inVocabulary, undefined);
    assert.equal((second.payload as any)?.example_sentences?.length, 1);
    assert.deepEqual((second.payload as any)?.synonyms, ['lexicon']);
    assert.equal((second.payload as any)?.etymology, 'from Latin vocabularium');

    // 模拟刷新页面清空 L1，仅保留 L2 sessionStorage 精简缓存：
    // peekDictionaryCache 仍能读到 L2 摘要，但 queryDictionaryWithEnrichmentPoll 会重拉完整词条
    const savedSession = ssStore['sa_dict_result_cache_v1'];
    clearDictionaryCache();
    ssStore['sa_dict_result_cache_v1'] = savedSession;
    const summary = peekDictionaryCache({ word: 'vocabulary', dictType: 'en_zh_bidirectional' });
    assert.equal((summary?.payload as any)?.translation_main, '词汇量；全部词汇');
    assert.equal((summary?.payload as any)?.example_sentences, undefined);

    const refetched = await queryDictionaryWithEnrichmentPoll(
      { word: 'vocabulary', dictType: 'en_zh_bidirectional' },
      { maxAttempts: 1, intervalMs: 0 },
    );
    assert.equal(fetchCalls, 3);
    assert.equal((refetched.payload as any)?.example_sentences?.length, 1);
  } finally {
    clearDictionaryCache();
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'sessionStorage', { value: prevSS, configurable: true });
  }
});
