/**
 * 轻量级英汉释义批量缓存与补译服务（方案 A：L1 源头透传 + L2 批量轻兜底）
 * - 公共缓存表 term_gloss_cache 仅保存通用英汉简明释义与音标，绝不写入任何用户画像或私密笔记
 * - vocabulary / dict_query_log 二次查询严格按 user_id 隔离
 * - 兼容 better-sqlite3 与 node:sqlite（仅依赖 db.exec / db.prepare(...).get/all/run）
 */

'use strict';

const PLACEHOLDER_PATTERNS = [
  '目标词的中文简明翻译',
  '中文释义加载中',
  '释义查询中',
  '翻译查询中',
  '暂无释义',
];

function ensureTermGlossTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS term_gloss_cache (
      term_key TEXT PRIMARY KEY,
      term_raw TEXT NOT NULL,
      meaning_zh TEXT NOT NULL,
      phonetic TEXT DEFAULT '',
      source TEXT DEFAULT 'llm',
      updated_at INTEGER NOT NULL
    )
  `);
}

function normalizeTermKey(term) {
  return String(term || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function cleanMeaningText(text) {
  const val = String(text || '').trim();
  if (!val) return '';
  for (const pat of PLACEHOLDER_PATTERNS) {
    if (val.includes(pat)) return '';
  }
  return val;
}

function stripThinkBlock(raw) {
  try {
    const guard = require('./difyResponseGuard');
    if (typeof guard.stripThinkTags === 'function') {
      return guard.stripThinkTags(String(raw || ''));
    }
  } catch (_) {
    // fallback regex below
  }
  return String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function pickMeaningFromObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const nested = obj.payload && typeof obj.payload === 'object' ? obj.payload : null;
  const candidates = [
    obj.meaning,
    obj.meaning_zh,
    obj.zh_meaning,
    obj.translation_main,
    obj.translation,
    nested?.meaning,
    nested?.meaning_zh,
    nested?.zh_meaning,
    nested?.translation_main,
    nested?.translation,
  ];
  for (const c of candidates) {
    const cleaned = cleanMeaningText(c);
    if (cleaned) return cleaned;
  }
  return '';
}

function pickPhoneticFromObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const nested = obj.payload && typeof obj.payload === 'object' ? obj.payload : null;
  const val = obj.phonetic || nested?.phonetic || '';
  return typeof val === 'string' ? val.trim() : '';
}

function extractMeaningsFromItems(items) {
  const out = {};
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawText = String(item.word || item.phrase || item.sentence || item.text || item.name || '').trim();
    if (!rawText) continue;
    const meaning = pickMeaningFromObject(item);
    if (!meaning) continue;
    const phonetic = pickPhoneticFromObject(item);
    const entry = phonetic ? { meaning, phonetic } : { meaning };
    const lowerTrim = rawText.toLowerCase().trim();
    const normKey = normalizeTermKey(rawText);
    out[lowerTrim] = entry;
    if (normKey !== lowerTrim) {
      out[normKey] = entry;
    }
  }
  return out;
}

function deduplicateTerms(terms, maxCount = 40) {
  const result = [];
  const seen = new Set();
  if (!Array.isArray(terms)) return result;
  for (const raw of terms) {
    const cleanRaw = typeof raw === 'string'
      ? raw.trim()
      : String(raw?.word || raw?.phrase || raw?.sentence || raw?.text || '').trim();
    if (!cleanRaw) continue;
    const norm = normalizeTermKey(cleanRaw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    result.push({ raw: cleanRaw, key: cleanRaw.toLowerCase().trim(), norm });
    if (result.length >= maxCount) break;
  }
  return result;
}

function readGlossCacheBatch(db, terms, userId = '') {
  const items = deduplicateTerms(terms, 120);
  const meanings = {};
  if (items.length === 0) return meanings;

  const byNorm = new Map();
  for (const it of items) {
    if (!byNorm.has(it.norm)) byNorm.set(it.norm, []);
    byNorm.get(it.norm).push(it);
  }

  const assignHit = (norm, entry) => {
    const list = byNorm.get(norm);
    if (!list || !entry?.meaning) return;
    for (const it of list) {
      meanings[it.key] = entry;
    }
  };

  // 1) 公共轻释义表 term_gloss_cache（仅通用英汉简明释义，无用户隐私）
  try {
    const normKeys = Array.from(byNorm.keys());
    const placeholders = normKeys.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT term_key, meaning_zh, phonetic
      FROM term_gloss_cache
      WHERE term_key IN (${placeholders})
    `).all(...normKeys);
    for (const row of rows || []) {
      const meaning = cleanMeaningText(row.meaning_zh);
      if (!meaning) continue;
      const phonetic = String(row.phonetic || '').trim();
      assignHit(row.term_key, phonetic ? { meaning, phonetic } : { meaning });
    }
  } catch (_) {
    // 表尚未初始化或不可读时降级跳过
  }

  const cleanUserId = String(userId || '').trim().slice(0, 64);
  if (!cleanUserId) return meanings;

  // 2) 未命中项：按 user_id 查 vocabulary
  let remaining = items.filter((it) => !meanings[it.key]);
  if (remaining.length > 0) {
    try {
      const raws = Array.from(new Set(remaining.map((it) => it.raw)));
      const placeholders = raws.map(() => '?').join(', ');
      const rows = db.prepare(`
        SELECT word, payload
        FROM vocabulary
        WHERE user_id = ? AND word COLLATE NOCASE IN (${placeholders})
        ORDER BY added_at DESC
      `).all(cleanUserId, ...raws);
      for (const row of rows || []) {
        const norm = normalizeTermKey(row.word);
        const list = byNorm.get(norm);
        if (!list || list.every((it) => meanings[it.key])) continue;
        let payload = {};
        try {
          payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {});
        } catch (_) {
          continue;
        }
        const meaning = pickMeaningFromObject(payload);
        if (!meaning) continue;
        const phonetic = pickPhoneticFromObject(payload);
        assignHit(norm, phonetic ? { meaning, phonetic } : { meaning });
      }
    } catch (_) {
      // ignore
    }
  }

  // 3) 仍未命中项：按 user_id 查 dict_query_log
  remaining = items.filter((it) => !meanings[it.key]);
  if (remaining.length > 0) {
    try {
      const raws = Array.from(new Set(remaining.map((it) => it.raw)));
      const placeholders = raws.map(() => '?').join(', ');
      const rows = db.prepare(`
        SELECT word, response_payload
        FROM dict_query_log
        WHERE user_id = ? AND is_success = 1 AND response_payload IS NOT NULL
          AND word COLLATE NOCASE IN (${placeholders})
        ORDER BY created_at DESC
      `).all(cleanUserId, ...raws);
      for (const row of rows || []) {
        const norm = normalizeTermKey(row.word);
        const list = byNorm.get(norm);
        if (!list || list.every((it) => meanings[it.key])) continue;
        let parsed = {};
        try {
          parsed = JSON.parse(row.response_payload);
        } catch (_) {
          continue;
        }
        const payload = parsed?.payload || parsed || {};
        const meaning = pickMeaningFromObject(payload);
        if (!meaning) continue;
        const phonetic = pickPhoneticFromObject(payload);
        assignHit(norm, phonetic ? { meaning, phonetic } : { meaning });
      }
    } catch (_) {
      // ignore
    }
  }

  return meanings;
}

function upsertGlossCacheBatch(db, meaningsMap, source = 'extract') {
  if (!meaningsMap || typeof meaningsMap !== 'object') return 0;
  let saved = 0;
  const now = Date.now();
  try {
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO term_gloss_cache (term_key, term_raw, meaning_zh, phonetic, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const seen = new Set();
    for (const [rawTerm, entry] of Object.entries(meaningsMap)) {
      const termRaw = String(rawTerm || '').trim();
      const termKey = normalizeTermKey(termRaw);
      if (!termKey || seen.has(termKey)) continue;
      const meaning = cleanMeaningText(typeof entry === 'string' ? entry : entry?.meaning);
      if (!meaning) continue;
      const phonetic = typeof entry === 'object' && entry?.phonetic ? String(entry.phonetic).trim() : '';
      seen.add(termKey);
      stmt.run(termKey, termRaw, meaning, phonetic, String(source || 'extract'), now);
      saved += 1;
    }
  } catch (err) {
    console.warn('[termGlossService] upsertGlossCacheBatch failed:', err.message);
  }
  return saved;
}

async function batchTranslateMissingTerms(terms, options = {}) {
  const cleanTerms = Array.isArray(terms)
    ? terms.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  if (cleanTerms.length === 0) return {};

  const contextHint = String(options.contextHint || '').trim().slice(0, 120);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const BATCH_SIZE = 20;
  const batches = [];
  for (let i = 0; i < cleanTerms.length; i += BATCH_SIZE) {
    batches.push(cleanTerms.slice(i, i + BATCH_SIZE));
    if (batches.length >= 2) break; // 单次最多并行 2 批（40 条）
  }

  let chatCompletionsFn = options.chatCompletionsImpl || null;
  let apiKey = options.apiKey || '';
  let models = options.models || null;
  if (!chatCompletionsFn) {
    const llmMod = require('./openaiCompatLlm');
    chatCompletionsFn = llmMod.chatCompletions;
    apiKey = apiKey || process.env.LISTEN_LLM_API_KEY || llmMod.DEFAULT_LLM_KEY;
    models = models || llmMod.getLlmModels();
  }

  const systemPrompt = [
    '你是资深政商务英汉词典助手。请把用户提供的 numbered 英文单词/短语/句子批量译为简明准确的中文。',
    '规则：',
    '1. 仅输出一个合法 JSON 对象，键为输入编号字符串（如 "0"、"1"），值为 {"meaning":"...","phonetic":"..."}。',
    '2. 单词：给出贴合商务语境的简明中文释义（≤16字），并提供 IPA 音标（如 "/.../"）。',
    '3. 短语：给出贴合商务语境的简明中文释义（≤20字），phonetic 留空字符串 ""。',
    '4. 句子：给出自然流畅的中文翻译，phonetic 留空字符串 ""。',
    '5. 严禁输出 markdown 代码块、解释说明或思考过程。',
  ].join('\n');

  const runBatch = async (batch) => {
    const numberedList = batch.map((t, idx) => `${idx}: ${t}`).join('\n');
    const userLines = [];
    if (contextHint) userLines.push(`主题语境：${contextHint}`);
    userLines.push('待译列表：');
    userLines.push(numberedList);

    try {
      const reqOpts = {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userLines.join('\n') },
        ],
        temperature: 0.1,
        timeoutMs,
      };
      if (apiKey) reqOpts.apiKey = apiKey;
      if (Array.isArray(models) && models.length > 0) reqOpts.models = [models[0]];

      const data = await chatCompletionsFn(reqOpts);
      const rawContent = data?.choices?.[0]?.message?.content || '';
      let clean = stripThinkBlock(rawContent).trim();
      const firstBrace = clean.indexOf('{');
      const lastBrace = clean.lastIndexOf('}');
      if (firstBrace === -1 || lastBrace <= firstBrace) {
        return {};
      }
      clean = clean.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(clean);
      const mapped = {};
      for (let idx = 0; idx < batch.length; idx += 1) {
        const val = parsed[String(idx)];
        if (!val) continue;
        const meaning = cleanMeaningText(typeof val === 'string' ? val : val?.meaning);
        if (!meaning) continue;
        const phonetic = typeof val === 'object' && val?.phonetic ? String(val.phonetic).trim() : '';
        const termKey = batch[idx].toLowerCase().trim();
        mapped[termKey] = phonetic ? { meaning, phonetic } : { meaning };
      }
      return mapped;
    } catch (err) {
      console.warn('[termGlossService] batchTranslateMissingTerms failed:', err?.message || err);
      return {};
    }
  };

  const results = await Promise.all(batches.map((b) => runBatch(b)));
  return Object.assign({}, ...results);
}

async function resolveBatchGloss(db, options = {}) {
  const {
    terms = [],
    userId = '',
    contextHint = '',
    allowLlm = true,
    timeoutMs = 15000,
    chatCompletionsImpl = null,
    apiKey = '',
    models = null,
  } = options;

  const deduped = deduplicateTerms(terms, 40);
  if (deduped.length === 0) {
    return { meanings: {}, cacheHitCount: 0, llmFilledCount: 0, missingKeys: [] };
  }

  const cached = readGlossCacheBatch(db, deduped.map((d) => d.raw), userId);
  const meanings = { ...cached };
  const cacheHitCount = deduped.filter((d) => !!meanings[d.key]).length;
  const missingItems = deduped.filter((d) => !meanings[d.key]);

  let llmFilledCount = 0;
  if (allowLlm && missingItems.length > 0) {
    const translated = await batchTranslateMissingTerms(
      missingItems.map((d) => d.raw),
      { contextHint, timeoutMs, chatCompletionsImpl, apiKey, models }
    );
    const toPersist = {};
    for (const item of missingItems) {
      const hit = translated[item.key] || translated[item.norm];
      if (hit && cleanMeaningText(hit.meaning)) {
        meanings[item.key] = hit;
        toPersist[item.raw] = hit;
        llmFilledCount += 1;
      }
    }
    if (llmFilledCount > 0) {
      upsertGlossCacheBatch(db, toPersist, 'llm');
    }
  }

  const missingKeys = deduped.filter((d) => !meanings[d.key]).map((d) => d.key);
  return {
    meanings,
    cacheHitCount,
    llmFilledCount,
    missingKeys,
  };
}

module.exports = {
  ensureTermGlossTable,
  normalizeTermKey,
  cleanMeaningText,
  extractMeaningsFromItems,
  readGlossCacheBatch,
  upsertGlossCacheBatch,
  batchTranslateMissingTerms,
  resolveBatchGloss,
};
