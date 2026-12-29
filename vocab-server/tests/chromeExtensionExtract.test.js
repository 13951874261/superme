const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ext = require('../chrome-extension/content-extract');

const EXT_DIR = path.join(__dirname, '../chrome-extension');

test('manifest.json 合法且包含最小权限，server.js 白名单全部 10 个文件完整就绪', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(Array.isArray(manifest.host_permissions), true);
  assert.equal(manifest.host_permissions.includes('https://app.liujingzhuwo.site/*'), true);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.action.default_popup, 'popup.html');

  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const m = serverSrc.match(/const CHROME_EXTENSION_FILES = \[([\s\S]*?)\];/);
  assert.ok(m, 'server.js 应定义 CHROME_EXTENSION_FILES');
  const files = Array.from(m[1].matchAll(/'([^']+)'/g)).map((x) => x[1]);
  assert.equal(files.length, 10);

  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const name of files) {
    const full = path.join(EXT_DIR, name);
    assert.equal(fs.existsSync(full), true, `缺少扩展文件: ${name}`);
    const buf = fs.readFileSync(full);
    assert.ok(buf.length > 0, `扩展文件为空: ${name}`);
    if (name.endsWith('.png')) {
      assert.equal(buf.subarray(0, 8).equals(pngSig), true, `非法 PNG 文件头: ${name}`);
    }
  }
});

test('rankCaptionTracks 按英文人工 > 英文自动 > 中文人工 > 中文自动 > 其他排序', () => {
  const ranked = ext.rankCaptionTracks([
    { languageCode: 'fr', name: { simpleText: 'French' }, baseUrl: '//example.com/fr' },
    { languageCode: 'zh-Hans', name: { simpleText: '中文（自动）' }, kind: 'asr', baseUrl: 'https://example.com/zh-asr' },
    { languageCode: 'en', name: { simpleText: 'English (auto)' }, kind: 'asr', baseUrl: 'https://example.com/en-asr' },
    { languageCode: 'zh-CN', name: { simpleText: '中文（简体）' }, baseUrl: 'https://example.com/zh' },
    { languageCode: 'en-US', name: { simpleText: 'English' }, baseUrl: 'https://example.com/en' },
  ]);

  assert.deepEqual(
    ranked.map((t) => t.languageCode),
    ['en-US', 'en', 'zh-CN', 'zh-Hans', 'fr'],
  );
  assert.equal(ranked[4].baseUrl, 'https://example.com/fr');
  assert.equal(ranked[1].isAuto, true);
  assert.equal(ranked[0].isAuto, false);
});

test('parseYoutubeTimedText 支持 json3、XML、实体解码与连续重复行去重', () => {
  const json3 = JSON.stringify({
    events: [
      { segs: [{ utf8: 'Strategic ' }, { utf8: 'alignment &amp; focus.' }] },
      { segs: [{ utf8: 'Strategic alignment &amp; focus.' }] },
      { segs: [{ utf8: '   ' }] },
      { segs: [{ utf8: 'Root cause first.' }] },
    ],
  });
  assert.equal(
    ext.parseYoutubeTimedText(json3),
    'Strategic alignment & focus.\nRoot cause first.',
  );

  const xml = '<transcript><text start="0">It&#39;s &lt;clear&gt;</text><text start="1">It\'s &lt;clear&gt;</text><text start="2">Execute cleanly.</text></transcript>';
  assert.equal(
    ext.parseYoutubeTimedText(xml),
    "It's <clear>\nExecute cleanly.",
  );
});

test('parseBilibiliSubtitleJson 解析正文并处理空/非法输入', () => {
  const raw = JSON.stringify({
    body: [
      { content: '第一句重点内容' },
      { content: '第一句重点内容' },
      { content: '  ' },
      { content: '第二句 &quot;核心结论&quot;' },
    ],
  });
  assert.equal(
    ext.parseBilibiliSubtitleJson(raw),
    '第一句重点内容\n第二句 "核心结论"',
  );
  assert.equal(ext.parseBilibiliSubtitleJson('not-json'), '');
  assert.equal(ext.parseBilibiliSubtitleJson({ body: [] }), '');
});

test('extractBalancedJsonObject、detectVideoPlatform 与 buildImportPayload 行为正确', () => {
  const html = 'window.test = 1; var ytInitialPlayerResponse = {"videoDetails":{"title":"Quote \\"}\\" test","videoId":"abc"},"nested":{"ok":true}}; var next = 2;';
  const parsed = ext.extractBalancedJsonObject(html, 'ytInitialPlayerResponse =');
  assert.equal(parsed.videoDetails.title, 'Quote "}" test');
  assert.equal(parsed.nested.ok, true);

  assert.deepEqual(
    ext.detectVideoPlatform('https://www.youtube.com/watch?v=bgvU_5rOyjI'),
    { platform: 'youtube', videoId: 'bgvU_5rOyjI', sourceUrl: 'https://www.youtube.com/watch?v=bgvU_5rOyjI' },
  );
  assert.equal(ext.detectVideoPlatform('https://youtu.be/xyz123').videoId, 'xyz123');
  assert.equal(ext.detectVideoPlatform('https://www.youtube.com/shorts/short99').videoId, 'short99');
  assert.equal(ext.detectVideoPlatform('https://www.bilibili.com/video/BV1xx411c7mD?p=1').bvid, 'BV1xx411c7mD');
  assert.equal(ext.detectVideoPlatform('https://example.com/article').platform, 'unsupported');

  const payload = ext.buildImportPayload({
    title: '  My Talk  ',
    text: '  Hello world transcript content.  ',
    sourceUrl: 'https://www.youtube.com/watch?v=bgvU_5rOyjI',
    durationSec: 91.4,
  });
  assert.equal(payload.autoProcess, true);
  assert.equal(payload.format, 'txt');
  assert.equal(payload.title, 'My Talk');
  assert.equal(payload.durationSec, 91);
});

test('findTranscriptParams 与 parseYoutubeTranscriptResponse 支持嵌套结构、循环引用与新旧模型', () => {
  const initialData = {
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            continuationItemRenderer: {
              continuationEndpoint: {
                getTranscriptEndpoint: {
                  params: 'CgtiZ3ZVXzVyT3lqSRIOQ2dBU0FtVnVHZ0ElM0QlM0Q%3D',
                },
              },
            },
          },
        },
      },
    ],
  };
  initialData.self = initialData;
  assert.equal(
    ext.findTranscriptParams(initialData),
    'CgtiZ3ZVXzVyT3lqSRIOQ2dBU0FtVnVHZ0ElM0QlM0Q%3D',
  );
  assert.equal(ext.findTranscriptParams({ empty: true }), '');
  assert.equal(ext.findTranscriptParams(null), '');

  const transcriptResp = {
    actions: [
      {
        updateEngagementPanelAction: {
          content: {
            transcriptRenderer: {
              content: {
                transcriptSearchPanelRenderer: {
                  body: {
                    transcriptSegmentListRenderer: {
                      initialSegments: [
                        {
                          transcriptSegmentRenderer: {
                            snippet: { runs: [{ text: 'Good evening, ' }, { text: 'welcome &amp; thank you.' }] },
                          },
                        },
                        {
                          transcriptSegmentRenderer: {
                            snippet: { simpleText: 'Good evening, welcome & thank you.' },
                          },
                        },
                        {
                          transcriptSegmentViewModel: {
                            snippet: { content: 'Breaking news from Washington.' },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
  };
  assert.equal(
    ext.parseYoutubeTranscriptResponse(transcriptResp),
    'Good evening, welcome & thank you.\nBreaking news from Washington.',
  );

  const ranked = ext.rankCaptionTracks([
    { languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://example.com/en', videoId: 'abc123' },
  ]);
  assert.equal(ranked[0].videoId, 'abc123');
});
