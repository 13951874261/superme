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
    DIFY_FETCH_API_KEY: undefined,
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
    DIFY_FETCH_API_KEY: undefined,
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

test('fetchUrlContent prioritizes Firecrawl /v1/web/fetch over Crawl4AI /md and parses content.text', async () => {
  await withEnv({
    FETCH_ENDPOINT_BASE: 'http://192.210.136.140:20128/v1',
    DIFY_FETCH_API_KEY: 'primary-firecrawl-key',
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'fallback-crawl-token',
    AOW_CRAWL_API_KEY: undefined,
  }, async () => {
    const calls = [];
    const r = await fetchUrlContent('https://en.wikipedia.org/wiki/Newspaper', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers, body) => {
        calls.push({ url, auth: headers.Authorization, body: JSON.parse(body) });
        return {
          status: 200,
          text: JSON.stringify({
            provider: 'firecrawl',
            title: 'Newspaper - Wikipedia',
            content: { format: 'markdown', text: '# Newspaper\n\nA newspaper is a periodical publication.', length: 48 },
          }),
        };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://192.210.136.140:20128/v1/web/fetch');
    assert.equal(calls[0].auth, 'Bearer primary-firecrawl-key');
    assert.deepEqual(calls[0].body, {
      model: 'firecrawl',
      url: 'https://en.wikipedia.org/wiki/Newspaper',
      format: 'markdown',
      max_characters: 0,
    });
    assert.equal(r.title, 'Newspaper - Wikipedia');
    assert.match(r.markdown, /periodical publication/);
  });
});

test('fetchUrlContent falls back to Crawl4AI /md when primary Firecrawl fails', async () => {
  await withEnv({
    FETCH_ENDPOINT_BASE: 'http://192.210.136.140:20128/v1',
    DIFY_FETCH_API_KEY: 'primary-firecrawl-key',
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'fallback-crawl-token',
    AOW_CRAWL_API_KEY: undefined,
  }, async () => {
    const calls = [];
    const r = await fetchUrlContent('https://en.wikipedia.org/wiki/Newspaper', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers, body) => {
        calls.push({ url, auth: headers.Authorization, body: JSON.parse(body) });
        if (calls.length === 1) return { status: 502, text: 'upstream unavailable' };
        return {
          status: 200,
          text: JSON.stringify({
            success: true,
            markdown: '# Newspaper\n\nFallback body returned by Crawl4AI.',
          }),
        };
      },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://192.210.136.140:20128/v1/web/fetch');
    assert.equal(calls[1].url, 'https://crawl.234124123.xyz/md');
    assert.equal(calls[1].auth, 'Bearer fallback-crawl-token');
    assert.deepEqual(calls[1].body, { url: 'https://en.wikipedia.org/wiki/Newspaper' });
    assert.equal(r.title, 'Newspaper');
    assert.match(r.markdown, /Fallback body returned by Crawl4AI/);
  });
});

test('fetchAndExtractWebArticle prioritizes Firecrawl /v1/web/fetch when both providers are configured', async () => {
  await withEnv({
    FETCH_ENDPOINT_BASE: 'http://192.210.136.140:20128/v1',
    DIFY_FETCH_API_KEY: 'primary-firecrawl-key',
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'fallback-crawl-token',
    AOW_CRAWL_API_KEY: undefined,
  }, async () => {
    const calls = [];
    const r = await fetchAndExtractWebArticle('https://en.wikipedia.org/wiki/Newspaper', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url, headers, body) => {
        calls.push({ url, auth: headers.Authorization, body: JSON.parse(body) });
        return {
          status: 200,
          text: JSON.stringify({
            provider: 'firecrawl',
            title: 'Newspaper - Wikipedia',
            content: {
              format: 'markdown',
              text: 'Skip to main content\n# Newspaper\n\nA newspaper is a periodical publication containing written information about current events.\n\n## Recommended\nIgnore this noise.',
            },
          }),
        };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://192.210.136.140:20128/v1/web/fetch');
    assert.equal(calls[0].auth, 'Bearer primary-firecrawl-key');
    assert.deepEqual(calls[0].body, {
      model: 'firecrawl',
      url: 'https://en.wikipedia.org/wiki/Newspaper',
      format: 'markdown',
      max_characters: 0,
    });
    assert.equal(r.title, 'Newspaper');
    assert.match(r.markdown, /periodical publication/);
    assert.doesNotMatch(r.markdown, /Skip to main content|Ignore this noise/);
  });
});

test('fetchAndExtractWebArticle falls back to Crawl4AI, reports combined failure, and preserves ANTI_BOT_BLOCKED', async () => {
  await withEnv({
    FETCH_ENDPOINT_BASE: 'http://192.210.136.140:20128/v1',
    DIFY_FETCH_API_KEY: 'primary-firecrawl-key',
    CRAWL4AI_BASE_URL: 'https://crawl.234124123.xyz',
    CRAWL4AI_API_TOKEN: 'fallback-crawl-token',
    AOW_CRAWL_API_KEY: undefined,
  }, async () => {
    const calls = [];
    const ok = await fetchAndExtractWebArticle('https://example.com/news', {
      validateUrl: async () => true,
      postJsonWithRetry: async (url) => {
        calls.push(url);
        if (calls.length === 1) throw new Error('ETIMEDOUT');
        return {
          status: 200,
          text: JSON.stringify({
            success: true,
            markdown: '# Fallback Story\n\nClean content recovered from Crawl4AI fallback.',
          }),
        };
      },
    });
    assert.deepEqual(calls, ['http://192.210.136.140:20128/v1/web/fetch', 'https://crawl.234124123.xyz/md']);
    assert.equal(ok.title, 'Fallback Story');
    assert.match(ok.markdown, /recovered from Crawl4AI/);

    await assert.rejects(
      () => fetchAndExtractWebArticle('https://example.com/both-fail', {
        validateUrl: async () => true,
        postJsonWithRetry: async (url) => ({ status: url.includes('/web/fetch') ? 502 : 503, text: 'down' }),
      }),
      (err) => err.skipFallback === true
        && err.message.includes('Firecrawl fetch failed: 502')
        && err.message.includes('Crawl4AI fallback failed: Crawl4AI crawl failed: 503')
    );

    await assert.rejects(
      () => fetchAndExtractWebArticle('https://www.wsj.com/blocked', {
        validateUrl: async () => true,
        postJsonWithRetry: async (url) => (
          url.includes('/web/fetch')
            ? { status: 500, text: 'generic error' }
            : { status: 502, text: JSON.stringify({ detail: 'DataDome captcha' }) }
        ),
      }),
      (err) => err.code === 'ANTI_BOT_BLOCKED' && err.skipFallback === true
    );
  });
});
