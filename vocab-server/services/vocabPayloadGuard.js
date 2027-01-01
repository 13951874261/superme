'use strict';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

function isManualCustomPayload(dictType, payload) {
  if (dictType === 'manual_custom') return true;
  const source = payload && typeof payload === 'object' && typeof payload.source === 'string'
    ? payload.source
    : '';
  return source.includes('手动');
}

function valuesEqual(a, b) {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function computeChangedPayloadKeys(beforeObj, afterObj) {
  const before = beforeObj && typeof beforeObj === 'object' ? beforeObj : {};
  const after = afterObj && typeof afterObj === 'object' ? afterObj : {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  return keys.filter((key) => !valuesEqual(before[key], after[key])).sort();
}

function pickFirstNonEmptyString(obj, keys) {
  for (const key of keys) {
    if (isNonEmptyString(obj[key])) return obj[key];
  }
  return '';
}

function hasNonEmptyExamples(obj) {
  return isNonEmptyArray(obj.examples) || isNonEmptyArray(obj.example_sentences);
}

/**
 * 仅补缺合并：保护已有非空人工文本、来源与例句，仅用 incoming 补全空缺与扩展字段。
 */
function mergePayloadEnrichOnly(existingPayload, incomingPayload) {
  const before = existingPayload && typeof existingPayload === 'object' ? existingPayload : {};
  const incoming = incomingPayload && typeof incomingPayload === 'object' ? incomingPayload : {};
  const merged = { ...before };

  // 1. 释义组：三者任一非空则整组保留已有值，禁止被 incoming 任意释义覆盖
  const existingMeaning = pickFirstNonEmptyString(before, ['meaning', 'translation_main', 'meaning_zh']);
  const incomingMeaning = pickFirstNonEmptyString(incoming, ['meaning', 'translation_main', 'meaning_zh']);
  if (!existingMeaning && incomingMeaning) {
    merged.meaning = incomingMeaning;
    merged.translation_main = incomingMeaning;
    merged.meaning_zh = incomingMeaning;
  } else if (existingMeaning) {
    if (!isNonEmptyString(merged.meaning)) merged.meaning = existingMeaning;
    if (!isNonEmptyString(merged.translation_main)) merged.translation_main = existingMeaning;
    if (!isNonEmptyString(merged.meaning_zh)) merged.meaning_zh = existingMeaning;
  }

  // 2. 其他受保护文本字段：已有非空绝不覆盖，仅空缺时补入
  const protectedTextKeys = [
    'definition_en',
    'business_note',
    'business_notes',
    'phonetic',
    'partOfSpeech',
    'pos',
  ];
  for (const key of protectedTextKeys) {
    if (!isNonEmptyString(before[key]) && isNonEmptyString(incoming[key])) {
      merged[key] = incoming[key];
    }
  }

  // 3. source 保护：已有非空 source 保持不变，将 incoming.source 记录在 enriched_by
  if (isNonEmptyString(before.source)) {
    merged.source = before.source;
    if (isNonEmptyString(incoming.source) && incoming.source !== before.source) {
      merged.enriched_by = incoming.source;
    }
  } else if (isNonEmptyString(incoming.source)) {
    merged.source = incoming.source;
  }

  // 4. 受保护例句字段：仅当 existing 的 examples 和 example_sentences 均为空时才采用 incoming
  if (!hasNonEmptyExamples(before)) {
    if (isNonEmptyArray(incoming.examples)) {
      merged.examples = incoming.examples;
    }
    if (isNonEmptyArray(incoming.example_sentences)) {
      merged.example_sentences = incoming.example_sentences;
    } else if (isNonEmptyArray(incoming.examples) && !isNonEmptyArray(merged.example_sentences)) {
      merged.example_sentences = incoming.examples;
    }
  }

  // 5. 允许补缺的扩展数组字段
  const enrichArrayKeys = [
    'synonyms',
    'antonyms',
    'collocations',
    'idioms',
    'business_examples',
  ];
  for (const key of enrichArrayKeys) {
    if (!isNonEmptyArray(before[key]) && isNonEmptyArray(incoming[key])) {
      merged[key] = incoming[key];
    }
  }

  // 6. 允许补缺的扩展文本/对象字段
  const enrichTextKeys = ['etymology', 'level', 'direction_resolved'];
  for (const key of enrichTextKeys) {
    if (!isNonEmptyString(before[key]) && isNonEmptyString(incoming[key])) {
      merged[key] = incoming[key];
    }
  }
  if (!before.cambridge_raw && incoming.cambridge_raw && typeof incoming.cambridge_raw === 'object') {
    merged.cambridge_raw = incoming.cambridge_raw;
  }

  const changedKeys = computeChangedPayloadKeys(before, merged);
  return { merged, changedKeys };
}

module.exports = {
  isManualCustomPayload,
  mergePayloadEnrichOnly,
  computeChangedPayloadKeys,
};
