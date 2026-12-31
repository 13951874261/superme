const http = require('http');
const https = require('https');
const { runWithResilience } = require('./upstreamAiClient');

const DEFAULT_LLM_URL = 'http://192.210.136.140:20128/v1/chat/completions';
const DEFAULT_LLM_KEY = '';
const DEFAULT_LLM_MODELS = ['mart_cursor'];

function isUsableLlmKey(value) {
  const key = String(value || '').trim();
  if (!key) return false;
  if (key.includes('your-custom-key')) return false;
  return true;
}

function getLlmUrl() {
  return process.env.LLM_URL || process.env.WRITE_GOVERNANCE_LLM_URL || DEFAULT_LLM_URL;
}

function getLlmKey(override) {
  const candidates = [
    override,
    process.env.LLM_API_KEY,
    process.env.LISTEN_LLM_API_KEY,
    process.env.VOCAB_MATRIX_LLM_API_KEY,
    process.env.WRITE_GOVERNANCE_LLM_KEY,
    DEFAULT_LLM_KEY,
  ];
  for (const candidate of candidates) {
    if (isUsableLlmKey(candidate)) return String(candidate).trim();
  }
  return DEFAULT_LLM_KEY;
}

function getLlmModels() {
  const fromEnv = String(process.env.LLM_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_LLM_MODELS.slice();
}

function extractAssistantContent(data) {
  return String(data?.choices?.[0]?.message?.content || '');
}

function extractJsonObject(content) {
  let s = String(content || '').trim();
  // Strip common reasoning wrappers / fences before locating JSON
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  s = s.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '').trim();
  const fence = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();

  const match = s.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('LLM did not return JSON');

  const candidate = match[0];
  try {
    return JSON.parse(candidate);
  } catch (err) {
    const fixed = candidate.replace(/,(\s*[}\]])/g, '$1');
    try {
      return JSON.parse(fixed);
    } catch {
      throw new Error(`LLM did not return JSON (${err.message})`);
    }
  }
}

function postOnce(url, apiKey, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }

    const payload = JSON.stringify(bodyObj);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const isIpHost = /^\d{1,3}(\.\d{1,3}){3}$/.test(parsed.hostname);
    const insecureTls = process.env.LLM_INSECURE_TLS === '1'
      || process.env.LLM_INSECURE_TLS === 'true'
      || isIpHost;

    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
      ...(isHttps && insecureTls ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`LLM HTTP ${res.statusCode}: ${raw.slice(0, 200)}`);
          err.statusCode = res.statusCode;
          err.errorCode = res.statusCode === 401
            ? 'LLM_UPSTREAM_UNAUTHORIZED'
            : (res.statusCode === 429 || res.statusCode >= 500 ? 'LLM_UPSTREAM_OVERLOAD' : 'LLM_UPSTREAM_ERROR');
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(raw || '{}'));
        } catch (err) {
          reject(new Error(`LLM parse failed: ${err.message}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      const err = new Error('LLM timeout');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function chatCompletions({
  messages,
  temperature = 0.2,
  timeoutMs = 45000,
  apiKey,
  models,
  url,
  pool = 'realtime',
  channel = 'llm',
} = {}) {
  const targetUrl = url || getLlmUrl();
  const key = getLlmKey(apiKey);
  if (!isUsableLlmKey(key)) {
    const err = new Error('Server missing valid LLM API key');
    err.statusCode = 503;
    err.errorCode = 'LLM_CONFIG_INVALID';
    throw err;
  }
  const list = models && models.length ? models : getLlmModels();
  return runWithResilience({
    channel,
    pool,
    label: 'LLM',
    fn: async () => {
      let lastErr;
      for (const model of list) {
        try {
          return await postOnce(targetUrl, key, {
            model,
            messages,
            temperature,
            stream: false,
          }, timeoutMs);
        } catch (err) {
          lastErr = err;
          console.warn(`[LLM] model ${model} failed:`, err.message);
        }
      }
      throw lastErr || new Error('All LLM models failed');
    },
  });
}

module.exports = {
  chatCompletions,
  extractAssistantContent,
  extractJsonObject,
  getLlmUrl,
  getLlmKey,
  getLlmModels,
  isUsableLlmKey,
  DEFAULT_LLM_URL,
  DEFAULT_LLM_KEY,
  DEFAULT_LLM_MODELS,
};
