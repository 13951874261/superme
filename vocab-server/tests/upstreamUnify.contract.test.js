const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const webSrc = fs.readFileSync(path.join(root, 'services/webFetcher.js'), 'utf8');
const llm = require('../services/openaiCompatLlm');

assert.ok(
  serverSrc.includes("const DEFAULT_IMAGE_GEN_MODELS = [\n  'cx/gpt-image-2.5'\n];") ||
  serverSrc.includes("const DEFAULT_IMAGE_GEN_MODELS = [\r\n  'cx/gpt-image-2.5'\r\n];"),
  'image gen default model must be cx/gpt-image-2.5'
);
assert.ok(
  serverSrc.includes("IMAGE_GEN_BASE_URL || 'http://192.210.136.140:20128/v1'"),
  'image gen primary must point to http://192.210.136.140:20128/v1'
);
assert.ok(!serverSrc.includes('sk-97VoIHRT'), 'server.js must not contain hardcoded Agnes key');
assert.ok(!serverSrc.includes('sk-d2c5fb65'), 'server.js must not contain hardcoded router key');

assert.strictEqual(llm.DEFAULT_LLM_URL, 'http://192.210.136.140:20128/v1/chat/completions');
assert.strictEqual(llm.DEFAULT_LLM_KEY, '');
assert.deepStrictEqual(llm.DEFAULT_LLM_MODELS, ['mart_cursor']);
assert.strictEqual(llm.getLlmKey('sk-aow2api-your-custom-key'), llm.DEFAULT_LLM_KEY, 'placeholder override must return default (empty)');
assert.strictEqual(llm.getLlmKey(''), llm.DEFAULT_LLM_KEY, 'empty override must return default (empty)');
assert.ok(!serverSrc.includes('https://23.95.214.232/v1/chat/completions'), 'server.js must not hardcode old chat completions');

const articleSrc = fs.readFileSync(path.join(root, 'services/webArticleExtractor.js'), 'utf8');
assert.ok(webSrc.includes("FETCH_ENDPOINT_BASE || 'http://192.210.136.140:20128/v1'"), 'web fetch default must use the confirmed Firecrawl upstream');
assert.ok(articleSrc.includes("FETCH_ENDPOINT_BASE || 'http://192.210.136.140:20128/v1'"), 'web article extractor default must use the confirmed Firecrawl upstream');
assert.ok(webSrc.includes("model: 'firecrawl'"), 'web fetch model must be firecrawl');
assert.ok(webSrc.includes('process.env.DIFY_FETCH_API_KEY'), 'web fetch key must come from the environment');
assert.ok(!webSrc.includes("DIFY_FETCH_API_KEY || '"), 'web fetch must not contain a default API key');
assert.ok(!webSrc.includes('sk-d2c5fb65'), 'webFetcher must not contain hardcoded router key');
assert.ok(!webSrc.includes('4dbea06485e3'), 'webFetcher must not contain hardcoded crawl4ai token');
assert.ok(!articleSrc.includes('sk-d2c5fb65'), 'webArticleExtractor must not contain hardcoded router key');
assert.ok(!articleSrc.includes('4dbea06485e3'), 'webArticleExtractor must not contain hardcoded crawl4ai token');
assert.ok(webSrc.includes("parsed.protocol === 'https:'"), 'web fetch must pick http/https by protocol');
assert.ok(webSrc.includes('postJsonWithRetry('), 'web fetch must retry transient upstream errors');

const helperSrc = fs.readFileSync(path.join(root, 'services/openaiCompatLlm.js'), 'utf8');
assert.ok(helperSrc.includes("parsed.protocol === 'https:'"), 'LLM helper must pick http/https by protocol');

const liveServices = [
  'listenAnalysisService.js',
  'vocabPurifyService.js',
  'sentenceEvaluationService.js',
  'aestheticsFallback.js',
  'ascensionFallback.js',
  'writeGovernanceFallback.js',
  'vocabMatrixEnricher.js',
  'knowledgeDraftExtract.js',
  'vaultRefine.js',
  'audioTranscriptionService.js',
];
for (const name of liveServices) {
  const src = fs.readFileSync(path.join(root, 'services', name), 'utf8');
  assert.ok(!src.includes('https://23.95.214.232/v1/chat/completions'), `${name} must not hardcode old LLM URL`);
}

console.log('upstreamUnify contract passed');
