const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const llm = require('../services/openaiCompatLlm');

function extractFn(name) {
  const start = serverSrc.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < serverSrc.length; i++) {
    const ch = serverSrc[i];
    if (ch === '{') {
      depth += 1;
      inBrace = true;
    } else if (ch === '}') {
      depth -= 1;
      if (inBrace && depth === 0) return serverSrc.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

test('SSE image-gen response parser and URL-safe base64 normalization decode to valid PNG bytes', () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xfb, 0xff, 0xfe, 0x3e]);
  const urlSafeB64 = pngHeader.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sseBody = `event: progress\ndata: {"status":"working"}\n\nevent: done\ndata: {"created":1,"data":[{"b64_json":"${urlSafeB64}"}]}\n\n`;

  const code = [
    extractFn('normalizeBase64'),
    extractFn('parseImageGenResponseText'),
    extractFn('extractGeneratedImageUrl'),
    'module.exports = { normalizeBase64, parseImageGenResponseText, extractGeneratedImageUrl };',
  ].join('\n');
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports });

  const parsed = mod.exports.parseImageGenResponseText(sseBody, 'text/event-stream');
  const { imageUrl } = mod.exports.extractGeneratedImageUrl(parsed);
  assert.ok(imageUrl.startsWith('data:image/png;base64,'));
  const decoded = Buffer.from(imageUrl.slice('data:image/png;base64,'.length), 'base64');
  assert.deepEqual(decoded, pngHeader);
});

test('cx/gpt-image-2.5 payload matches gateway contract and Accept header is text/event-stream', () => {
  const code = [extractFn('buildImageGenerationPayload'), 'module.exports = { buildImageGenerationPayload };'].join('\n');
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports });
  const payload = mod.exports.buildImageGenerationPayload('cx/gpt-image-2.5', 'A cute cat');
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
    model: 'cx/gpt-image-2.5',
    prompt: 'A cute cat',
    n: 1,
    size: 'auto',
    quality: 'auto',
    background: 'auto',
    image_detail: 'high',
    output_format: 'png',
    watermark: true,
    prompt_extend: true,
  });
  assert.ok(serverSrc.includes("Accept: 'text/event-stream'"));
});

test('openaiCompatLlm uses new gateway defaults with zero hardcoded plaintext keys', () => {
  assert.equal(llm.DEFAULT_LLM_URL, 'http://192.210.136.140:20128/v1/chat/completions');
  assert.deepEqual(llm.DEFAULT_LLM_MODELS, ['mart_cursor']);
  assert.equal(llm.DEFAULT_LLM_KEY, '');

  const prevLlmApiKey = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = 'env-test-key';
  try {
    assert.equal(llm.getLlmKey(''), 'env-test-key');
  } finally {
    if (prevLlmApiKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = prevLlmApiKey;
  }

  assert.ok(!serverSrc.includes('sk-d2c5fb65'));
  assert.ok(!serverSrc.includes('sk-97VoIHRT'));
  const llmSrc = fs.readFileSync(path.join(root, 'services/openaiCompatLlm.js'), 'utf8');
  assert.ok(!llmSrc.includes('sk-d2c5fb65'));
});
