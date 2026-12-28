'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isManualCustomPayload,
  mergePayloadEnrichOnly,
  computeChangedPayloadKeys,
} = require('../services/vocabPayloadGuard');

test('isManualCustomPayload 识别 dict_type=manual_custom 与手动 source', () => {
  assert.equal(isManualCustomPayload('manual_custom', {}), true);
  assert.equal(isManualCustomPayload('en_zh_bidirectional', { source: '手动录入闪卡' }), true);
  assert.equal(isManualCustomPayload('en_zh_bidirectional', { source: '手动编辑闪卡' }), true);
  assert.equal(isManualCustomPayload('en_zh_bidirectional', { source: 'Dictionary Panel' }), false);
});

test('mergePayloadEnrichOnly 保护手工释义、例句和 source，仅补全空缺与扩展字段', () => {
  const existing = {
    translation_main: '[TEST-QA] 261228043252 持久化测试',
    examples: ['[TEST-QA] example'],
    source: '手动录入闪卡',
    phonetic: '',
  };
  const incoming = {
    translation_main: '词汇；词汇量；词汇表',
    meaning: '词汇；词汇量；词汇表',
    meaning_zh: '词汇；词汇量；词汇表',
    phonetic: '/vəˈkæbjəleri/',
    partOfSpeech: 'n.',
    examples: [{ en: 'Other example', zh: '其他例句' }],
    example_sentences: [{ en: 'Other example', zh: '其他例句' }],
    synonyms: ['lexicon', 'glossary'],
    collocations: ['expand vocabulary'],
    etymology: 'from Latin vocabularium',
    source: 'dictionary_query_sync',
  };

  const { merged, changedKeys } = mergePayloadEnrichOnly(existing, incoming);

  // 受保护字段绝对不覆盖
  assert.equal(merged.translation_main, existing.translation_main);
  assert.equal(merged.meaning, existing.translation_main);
  assert.equal(merged.meaning_zh, existing.translation_main);
  assert.deepEqual(merged.examples, existing.examples);
  assert.equal(merged.source, '手动录入闪卡');
  assert.equal(merged.enriched_by, 'dictionary_query_sync');

  // 空缺与扩展字段被正常补入
  assert.equal(merged.phonetic, '/vəˈkæbjəleri/');
  assert.equal(merged.partOfSpeech, 'n.');
  assert.deepEqual(merged.synonyms, ['lexicon', 'glossary']);
  assert.deepEqual(merged.collocations, ['expand vocabulary']);
  assert.equal(merged.etymology, 'from Latin vocabularium');

  assert.ok(changedKeys.includes('phonetic'));
  assert.ok(changedKeys.includes('synonyms'));
  assert.ok(changedKeys.includes('enriched_by'));
  assert.ok(!changedKeys.includes('translation_main'));
  assert.ok(!changedKeys.includes('examples'));
  assert.ok(!changedKeys.includes('source'));
});

test('mergePayloadEnrichOnly 无增量时 changedKeys 为空数组', () => {
  const existing = {
    meaning: '测试释义',
    translation_main: '测试释义',
    meaning_zh: '测试释义',
    phonetic: '/test/',
    source: '手动录入闪卡',
    examples: ['Sample sentence.'],
    synonyms: ['trial'],
    enriched_by: 'dictionary_query_sync',
  };
  const incoming = {
    meaning: '新释义',
    translation_main: '新释义',
    phonetic: '/new/',
    source: 'dictionary_query_sync',
    examples: ['New sentence.'],
    synonyms: ['exam'],
  };

  const { changedKeys, merged } = mergePayloadEnrichOnly(existing, incoming);
  assert.deepEqual(changedKeys, []);
  assert.equal(merged.meaning, '测试释义');
  assert.equal(merged.phonetic, '/test/');
});

test('mergePayloadEnrichOnly 当 existing 完全为空时允许补入 incoming 全部字段', () => {
  const { merged, changedKeys } = mergePayloadEnrichOnly({}, {
    translation_main: '词汇',
    phonetic: '/v/',
    examples: [{ en: 'A word.', zh: '一个词。' }],
    source: 'dictionary_query_sync',
  });
  assert.equal(merged.meaning, '词汇');
  assert.equal(merged.translation_main, '词汇');
  assert.equal(merged.meaning_zh, '词汇');
  assert.equal(merged.phonetic, '/v/');
  assert.deepEqual(merged.examples, [{ en: 'A word.', zh: '一个词。' }]);
  assert.equal(merged.source, 'dictionary_query_sync');
  assert.ok(changedKeys.length > 0);
});

test('computeChangedPayloadKeys 准确识别增删改顶层字段', () => {
  const changed = computeChangedPayloadKeys(
    { a: 1, b: [1, 2], c: 'old' },
    { a: 1, b: [1, 3], d: 'added' },
  );
  assert.deepEqual(changed, ['b', 'c', 'd']);
});
