const assert = require('node:assert/strict');
const test = require('node:test');
const { fetchUrlContent } = require('../services/webFetcher');
const { fetchAndExtractWebArticle } = require('../services/webArticleExtractor');

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

test('fetchUrlContent uses Crawl4AI /md with Bearer token when configured (string and object markdown)', async () => {
  await withEnv({
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz/',
    CRAWL4AI_API_TOKEN: 'unit-test-crawl-token',
    DIFY_FETCH_API_KEY: undefined,
  }, async () => {
    const calls = [];
    const r1 = await fetchUrlContent('https://example.com', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers, body) => {
        calls.push({ url, headers, body: JSON.parse(body) });
        return {
          status: 200,
          text: JSON.stringify({ success: true, markdown: '# Example Domain\n\nThis domain is for use in illustrative examples.' }),
        };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://crawl.234124123.xyz/md');
    assert.equal(calls[0].headers.Authorization, 'Bearer unit-test-crawl-token');
    assert.deepEqual(calls[0].body, { url: 'https://example.com' });
    assert.equal(r1.title, 'Example Domain');
    assert.match(r1.markdown, /illustrative examples/);

    const r2 = await fetchUrlContent('https://example.com/fit', {
      validateUrl: async () => true,
      postJsonWithRetry: async () => ({
        status: 200,
        text: JSON.stringify({
          success: true,
          title: 'Object Fit Title',
          markdown: { fit_markdown: 'Clean body content extracted for executive reading.', raw_markdown: 'Noise + body' },
        }),
      }),
    });
    assert.equal(r2.title, 'Object Fit Title');
    assert.equal(r2.markdown, 'Clean body content extracted for executive reading.');
  });
});

test('fetchAndExtractWebArticle uses Crawl4AI /md, strips noise, and handles headingless pages', async () => {
  await withEnv({
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'unit-test-crawl-token',
    AOW_CRAWL_API_KEY: undefined,
  }, async () => {
    const noisy = await fetchAndExtractWebArticle('https://example.com/news', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers, body) => {
        assert.equal(url, 'https://crawl.234124123.xyz/md');
        assert.equal(headers.Authorization, 'Bearer unit-test-crawl-token');
        assert.deepEqual(JSON.parse(body), { url: 'https://example.com/news' });
        return {
          status: 200,
          text: JSON.stringify({
            success: true,
            markdown: 'Skip to main content\n# Key Brief\nExecutive summary line here with real substance.\n\n## Recommended\nIgnore this noise.',
          }),
        };
      },
    });
    assert.equal(noisy.title, 'Key Brief');
    assert.match(noisy.markdown, /Executive summary line/);
    assert.doesNotMatch(noisy.markdown, /Skip to main content|Ignore this noise/);

    const plain = await fetchAndExtractWebArticle('https://example.com/plain', {
      validateUrl: async () => true,
      postJsonWithRetry: async () => ({
        status: 200,
        text: JSON.stringify({ success: true, title: 'Plain Page', markdown: 'Simple concise body text without a markdown heading.' }),
      }),
    });
    assert.equal(plain.title, 'Plain Page');
    assert.match(plain.markdown, /Simple concise body text/);
  });
});

test('SSRF restrictions still return InvalidUrlError (400) when Crawl4AI is enabled', async () => {
  await withEnv({
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'unit-test-crawl-token',
  }, async () => {
    await assert.rejects(() => fetchUrlContent('http://127.0.0.1/secret'), (err) => err.statusCode === 400);
    await assert.rejects(() => fetchAndExtractWebArticle('http://169.254.169.254/latest/meta-data/'), (err) => err.statusCode === 400);
  });
});

test('redacted placeholder token is ignored and never sent as Bearer token', async () => {
  await withEnv({
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: '[REDACTED_SECRET]',
    DIFY_FETCH_API_KEY: 'fallback-key',
  }, async () => {
    const calls = [];
    const r = await fetchUrlContent('https://example.com', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers) => {
        calls.push({ url, auth: headers.Authorization });
        return { status: 200, text: JSON.stringify({ markdown: '# Fallback OK\n\nBody text here.' }) };
      },
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/web\/fetch$/);
    assert.equal(calls[0].auth, 'Bearer fallback-key');
    assert.equal(r.title, 'Fallback OK');
  });
});

test('DataDome/captcha 502 throws ANTI_BOT_BLOCKED with Chinese message and skipFallback=true', async () => {
  await withEnv({
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'unit-test-crawl-token',
  }, async () => {
    await assert.rejects(
      () => fetchAndExtractWebArticle('https://www.wsj.com/example', {
        validateUrl: async () => true,
        postJsonWithRetry: async () => ({
          status: 502,
          text: JSON.stringify({ detail: 'Blocked by anti-bot protection: DataDome captcha' }),
        }),
      }),
      (err) => err.code === 'ANTI_BOT_BLOCKED'
        && err.statusCode === 502
        && err.skipFallback === true
        && err.message.includes('反爬人机验证')
    );
  });

  const serverSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '../server.js'), 'utf8');
  const route = serverSrc.slice(
    serverSrc.indexOf("app.post('/api/materials/fetch-url'"),
    serverSrc.indexOf("app.post('/api/materials/upload-chunk'")
  );
  assert.match(route, /ANTI_BOT_BLOCKED/);
  assert.match(route, /skipFallback/);
});
