const https = require('https');
const http = require('http');
const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');
const { validateUrl, InvalidUrlError } = require('./urlValidator');
const { sanitizeMarkdown } = require('./markdownSanitizer');

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_HTML_RESPONSE_BYTES = 10 * 1024 * 1024;

function postJson(urlString, headers, body, insecureTls, maxBytes = MAX_HTML_RESPONSE_BYTES) {
  const parsed = new URL(urlString);
  const isHttps = parsed.protocol === 'https:';
  const payload = Buffer.from(body, 'utf8');
  const transport = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      callback(value);
    };
    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': payload.length },
      ...(isHttps && insecureTls ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = [];
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > maxBytes) {
          res.destroy(new Error(`AOW HTML response exceeds ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', (error) => finish(reject, error));
      res.on('end', () => finish(resolve, { status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (error) => finish(reject, error));
    const deadline = setTimeout(() => req.destroy(new Error('ETIMEDOUT')), REQUEST_TIMEOUT_MS);
    req.end(payload);
  });
}

const ANTI_BOT_MESSAGE = '该网站启用了反爬人机验证，暂不支持自动抓取，请手动复制正文或上传文件导入';

function isAntiBotBlockedError(status, text) {
  if (![403, 422, 502, 503].includes(Number(status))) return false;
  return /anti-bot|captcha|datadome|cloudflare.*challenge|human verification/i.test(String(text || ''));
}

function createAntiBotError(status, rawText) {
  const err = new Error(ANTI_BOT_MESSAGE);
  err.code = 'ANTI_BOT_BLOCKED';
  err.statusCode = 502;
  err.status = status;
  err.skipFallback = true;
  err.upstreamDetail = String(rawText || '').slice(0, 300);
  return err;
}

async function postJsonWithRetry(urlString, headers, body, insecureTls, maxBytes, deps = {}) {
  const post = deps.post || postJson;
  const now = deps.now || Date.now;
  const log = deps.log || console.info;
  const logTag = deps.logTag || 'AOW HTML';
  const errorPrefix = deps.errorPrefix || 'AOW HTML crawl failed';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const startedAt = now();
    log(`[${logTag}] attempt=${attempt} started timeoutMs=${REQUEST_TIMEOUT_MS}`);
    try {
      const response = await post(urlString, headers, body, insecureTls, maxBytes);
      const bytes = Buffer.byteLength(response.text || '', 'utf8');
      if (response.status < 200 || response.status >= 300) {
        if (isAntiBotBlockedError(response.status, response.text)) {
          const antiBotErr = createAntiBotError(response.status, response.text);
          antiBotErr.bytes = bytes;
          throw antiBotErr;
        }
        const error = new Error(`${errorPrefix}: ${response.status} - ${response.text.substring(0, 500)}`);
        error.status = response.status;
        error.bytes = bytes;
        throw error;
      }
      log(`[${logTag}] attempt=${attempt} success elapsedMs=${now() - startedAt} status=${response.status} bytes=${bytes}`);
      return response;
    } catch (error) {
      log(`[${logTag}] attempt=${attempt} failed elapsedMs=${now() - startedAt} status=${error.status || 0} bytes=${error.bytes || 0} error=${error.message}`);
      if (error.code === 'ANTI_BOT_BLOCKED' || attempt === 2 || !/ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED|ENETUNREACH|EAI_AGAIN/i.test(error.message)) throw error;
    }
  }
  throw new Error(`${logTag} request failed`);
}

const END_SECTION_PATTERN = /^(?:#{1,6}\s*)?(?:up next|related (?:stories|articles|content)|recommended(?: articles| content| for you)?|you may also like|most popular(?: news| opinion)?|further reading|more from|reader comments?|comments?|join the conversation|videos?|choose your .*subscription|continue reading|footer links|content frame|相关推荐|推荐阅读|热门(?:新闻|文章)?|评论|参与讨论|更多内容|页脚)\s*[:.!：。]?$/i;
const DROP_LINE_PATTERN = /^(?:skip to(?: main content|\.\.\.)?|advertisement|sponsored content|listen|\(\d+\s+min\)|copyright\s+©?|©\s*\d{4}|this copy is for your personal|an error has occurred|already a subscriber\?|subscribe now|sign in|continue to checkout|you can cancel anytime|跳至正文|广告|赞助内容|版权|订阅|登录)\b/i;

function extractArticleFromMarkdown(markdown, fallbackTitle = 'Untitled web page') {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const titleIndex = lines.findIndex((line) => /^#\s+\S/.test(line.trim()));
  if (titleIndex < 0) throw new Error('Article title not found in Markdown');
  const title = lines[titleIndex].trim().replace(/^#\s+/, '').trim() || fallbackTitle;
  const kept = [`# ${title}`];
  let substantiveLines = 0;
  for (const rawLine of lines.slice(titleIndex + 1)) {
    const line = rawLine.trim();
    if (substantiveLines > 0 && END_SECTION_PATTERN.test(line)) break;
    if (DROP_LINE_PATTERN.test(line)) continue;
    if (/^https?:\/\/\S+$/.test(line) || /^\* \*$/.test(line)) continue;
    kept.push(rawLine.trimEnd());
    if (line && !/^#{1,6}\s/.test(line) && !/^By$/i.test(line) && !/^!\[/.test(line)) substantiveLines++;
  }
  const cleaned = sanitizeMarkdown(kept.join('\n'));
  if (substantiveLines < 1 || cleaned.length < title.length + 20) {
    throw new Error('Article body not found in Markdown');
  }
  return { success: true, title, markdown: cleaned, length: cleaned.length };
}

function extractArticle(html, urlString) {
  const dom = new JSDOM(html, { url: urlString });
  const article = new Readability(dom.window.document).parse();
  dom.window.close();
  if (!article?.content || !article.textContent?.trim()) {
    throw new Error('Readability found no article content');
  }
  const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-' });
  turndown.remove(['script', 'style', 'noscript', 'iframe', 'form']);
  const body = sanitizeMarkdown(turndown.turndown(article.content));
  if (!body) throw new Error('Readability found no article content');
  const title = String(article.title || 'Untitled web page').trim();
  const markdown = body.match(/^#\s+/) ? body : `# ${title}\n\n${body}`;
  return extractArticleFromMarkdown(markdown, title);
}

function isUsableSecret(token) {
  const val = String(token || '').trim();
  return Boolean(val) && val !== '[REDACTED_SECRET]' && val !== 'sk-aow2api-your-custom-key';
}

function extractMarkdownFromPayload(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.markdown === 'string') return data.markdown;
  if (data.markdown && typeof data.markdown === 'object') {
    return data.markdown.fit_markdown || data.markdown.raw_markdown || data.markdown.markdown_with_citations || data.markdown.text || '';
  }
  if (data.result && typeof data.result === 'object') {
    if (typeof data.result.markdown === 'string') return data.result.markdown;
    if (data.result.markdown && typeof data.result.markdown === 'object') {
      return data.result.markdown.fit_markdown || data.result.markdown.raw_markdown || data.result.markdown.text || '';
    }
  }
  if (typeof data.content === 'string') return data.content;
  if (data.content && typeof data.content === 'object') {
    return data.content.markdown || data.content.text || '';
  }
  return '';
}

function buildExtractedArticle(rawMd, fallbackTitle, label) {
  const cleaned = sanitizeMarkdown(rawMd);
  if (!cleaned || cleaned.length < 20) {
    throw new Error(`${label} returned no readable Markdown`);
  }
  try {
    return extractArticleFromMarkdown(cleaned, fallbackTitle);
  } catch {
    const headingMatch = cleaned.match(/^#\s+(.+)$/m);
    const title = headingMatch ? headingMatch[1].trim() : fallbackTitle;
    return { success: true, title, markdown: cleaned, length: cleaned.length };
  }
}

async function fetchAndExtractWebArticle(urlString, deps = {}) {
  const validate = deps.validateUrl || validateUrl;
  if (!await validate(urlString)) {
    throw new InvalidUrlError('Web fetch failed: invalid URL or restricted network address');
  }
  const post = deps.postJsonWithRetry || postJsonWithRetry;
  const primaryApiKey = process.env.DIFY_FETCH_API_KEY ? String(process.env.DIFY_FETCH_API_KEY).trim() : '';
  const hasPrimary = isUsableSecret(primaryApiKey);
  const crawl4aiToken = process.env.CRAWL4AI_API_TOKEN ? String(process.env.CRAWL4AI_API_TOKEN).trim() : '';
  const hasCrawl4ai = isUsableSecret(crawl4aiToken);

  if (hasPrimary || hasCrawl4ai) {
    let primaryErr = null;
    if (hasPrimary) {
      const fetchBase = (process.env.FETCH_ENDPOINT_BASE || 'http://192.210.136.140:20128/v1').replace(/\/$/, '');
      const fetchEndpoint = `${fetchBase}/web/fetch`;
      const fetchInsecureTls = /^(1|true)$/i.test(process.env.FETCH_INSECURE_TLS || '')
        || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(new URL(fetchEndpoint).hostname);
      try {
        const fetchResp = await post(
          fetchEndpoint,
          {
            Authorization: `Bearer ${primaryApiKey}`,
            'Content-Type': 'application/json',
          },
          JSON.stringify({
            model: 'firecrawl',
            url: urlString,
            format: 'markdown',
            max_characters: 0,
          }),
          fetchInsecureTls,
          MAX_HTML_RESPONSE_BYTES,
          { logTag: 'Firecrawl', errorPrefix: 'Firecrawl fetch failed' }
        );
        if (fetchResp.status < 200 || fetchResp.status >= 300) {
          if (isAntiBotBlockedError(fetchResp.status, fetchResp.text)) {
            throw createAntiBotError(fetchResp.status, fetchResp.text);
          }
          const fetchErr = new Error(`Firecrawl fetch failed: ${fetchResp.status} - ${String(fetchResp.text || '').substring(0, 500)}`);
          fetchErr.status = fetchResp.status;
          throw fetchErr;
        }
        let fetchData;
        try {
          fetchData = JSON.parse(fetchResp.text || '{}');
        } catch {
          throw new Error(`Firecrawl fetch returned non-JSON: ${String(fetchResp.text || '').substring(0, 200)}`);
        }
        if (fetchData.success === false) {
          throw new Error(`Firecrawl fetch unsuccessful: ${fetchData.error || fetchData.message || 'unknown error'}`);
        }
        const rawMd = extractMarkdownFromPayload(fetchData);
        const fallbackTitle = fetchData.title || fetchData.metadata?.title || 'Untitled web page';
        return buildExtractedArticle(rawMd, fallbackTitle, 'Firecrawl');
      } catch (err) {
        if (!hasCrawl4ai) {
          if (err.code === 'ANTI_BOT_BLOCKED') throw err;
          if (err.status >= 400) err.skipFallback = true;
          throw err;
        }
        primaryErr = err;
        console.warn('[WebArticleExtractor] Primary Firecrawl failed, falling back to Crawl4AI:', err.message);
      }
    }

    if (hasCrawl4ai) {
      const crawlBase = (process.env.CRAWL4AI_BASE_URL || 'https://crawl.234124123.xyz').replace(/\/$/, '');
      const crawlEndpoint = `${crawlBase}/md`;
      const crawlInsecureTls = /^(1|true)$/i.test(process.env.CRAWL4AI_INSECURE_TLS || '')
        || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(new URL(crawlEndpoint).hostname);
      try {
        const crawlResp = await post(
          crawlEndpoint,
          {
            Authorization: `Bearer ${crawl4aiToken}`,
            'Content-Type': 'application/json',
          },
          JSON.stringify({ url: urlString }),
          crawlInsecureTls,
          MAX_HTML_RESPONSE_BYTES,
          { logTag: 'Crawl4AI', errorPrefix: 'Crawl4AI crawl failed' }
        );
        if (crawlResp.status < 200 || crawlResp.status >= 300) {
          if (isAntiBotBlockedError(crawlResp.status, crawlResp.text)) {
            throw createAntiBotError(crawlResp.status, crawlResp.text);
          }
          const crawlErr = new Error(`Crawl4AI crawl failed: ${crawlResp.status} - ${String(crawlResp.text || '').substring(0, 500)}`);
          crawlErr.status = crawlResp.status;
          if (crawlResp.status >= 400) crawlErr.skipFallback = true;
          throw crawlErr;
        }
        let crawlData;
        try {
          crawlData = JSON.parse(crawlResp.text || '{}');
        } catch {
          throw new Error(`Crawl4AI crawl returned non-JSON: ${String(crawlResp.text || '').substring(0, 200)}`);
        }
        if (crawlData.success === false) {
          throw new Error(`Crawl4AI crawl unsuccessful: ${crawlData.error || crawlData.message || 'unknown error'}`);
        }
        const rawMd = extractMarkdownFromPayload(crawlData);
        const fallbackTitle = crawlData.title || crawlData.metadata?.title || 'Untitled web page';
        return buildExtractedArticle(rawMd, fallbackTitle, 'Crawl4AI');
      } catch (err) {
        if (err.code === 'ANTI_BOT_BLOCKED') throw err;
        if (primaryErr) {
          if (primaryErr.code === 'ANTI_BOT_BLOCKED') throw primaryErr;
          const combined = new Error(`${primaryErr.message}; Crawl4AI fallback failed: ${err.message}`);
          combined.skipFallback = true;
          throw combined;
        }
        if (err.status >= 400) err.skipFallback = true;
        throw err;
      }
    }
  }
  const apiKey = process.env.AOW_CRAWL_API_KEY;
  if (!apiKey) throw new Error('Server missing AOW_CRAWL_API_KEY');
  const endpoint = process.env.AOW_CRAWL_ENDPOINT || 'https://aow2.234124123.xyz/aow/crawl';
  const insecureTls = /^(1|true)$/i.test(process.env.AOW_CRAWL_INSECURE_TLS || '')
    || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(new URL(endpoint).hostname);
  const response = await post(endpoint, {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  }, JSON.stringify({ url: urlString, format: 'html' }), insecureTls);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`AOW HTML crawl failed: ${response.status} - ${response.text.substring(0, 500)}`);
  }
  let data;
  try {
    data = JSON.parse(response.text || '{}');
  } catch {
    throw new Error(`AOW HTML crawl returned non-JSON: ${response.text.substring(0, 200)}`);
  }
  if (typeof data.html !== 'string' || !data.html.trim()) {
    throw new Error('AOW HTML crawl returned no HTML');
  }
  return extractArticle(data.html, urlString);
}

module.exports = { fetchAndExtractWebArticle, extractArticle, extractArticleFromMarkdown, postJson, postJsonWithRetry, isAntiBotBlockedError, ANTI_BOT_MESSAGE, REQUEST_TIMEOUT_MS };
