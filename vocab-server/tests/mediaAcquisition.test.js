const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  initMediaAssetsTable,
  createMediaAsset,
  getMediaAsset,
  deleteMediaAsset,
  cleanupExpiredMediaAssets,
  toPublicMediaAsset,
} = require('../services/mediaAssetService');
const {
  parseSubtitleToPlainText,
  classifyLocalMediaFile,
  mapFriendlyMediaError,
  importLocalMediaAsset,
  importTranscriptMediaAsset,
  acquireMediaFromUrl,
  dispatchAssetToProcessing,
} = require('../services/mediaAcquisitionService');

function openTestDb() {
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(':memory:');
  }
}

test('MediaAsset 生命周期、跨用户隔离与 TTL 过期清理', () => {
  const db = openTestDb();
  initMediaAssetsTable(db);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'media-assets-test-'));
  try {
    const userDir = path.join(tmpRoot, 'alice');
    fs.mkdirSync(userDir, { recursive: true });
    const filePath = path.join(userDir, 'old.m4a');
    fs.writeFileSync(filePath, 'fake-audio-bytes');

    const created = createMediaAsset(db, {
      userId: 'alice',
      sourceType: 'local_upload',
      title: 'old.m4a',
      kind: 'audio',
      status: 'ready',
      filePath,
      mimeType: 'audio/mp4',
      sizeBytes: 16,
      expiresAt: Date.now() - 1000,
    });

    // 跨用户隔离
    assert.ok(getMediaAsset(db, created.id, 'alice'));
    assert.equal(getMediaAsset(db, created.id, 'bob'), null);
    assert.equal(deleteMediaAsset(db, created.id, 'bob', { assetsRoot: tmpRoot }), false);
    assert.ok(fs.existsSync(filePath));

    // 对外序列化不暴露绝对路径
    const pub = toPublicMediaAsset(created);
    assert.equal(pub.filePath, undefined);
    assert.equal(pub.hasFile, true);
    assert.match(pub.downloadUrl, /^\/api\/media\/assets\/asset_/);

    // TTL 清理同时删除物理文件与数据库记录
    const cleaned = cleanupExpiredMediaAssets(db, { now: Date.now(), assetsRoot: tmpRoot });
    assert.equal(cleaned.removedCount, 1);
    assert.equal(cleaned.freedBytes, 16);
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(getMediaAsset(db, created.id, 'alice'), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parseSubtitleToPlainText 与 classifyLocalMediaFile 支持音视频及字幕并拒绝非法格式', () => {
  const srt = `1
00:00:00,000 --> 00:00:02,000
<i>Hello world</i>

2
00:00:02,100 --> 00:00:04,000
Hello world

3
00:00:04,100 --> 00:00:06,000
Welcome to &amp; learn.
`;
  assert.equal(parseSubtitleToPlainText(srt, '.srt'), 'Hello world\nWelcome to & learn.');
  assert.equal(parseSubtitleToPlainText('WEBVTT\n\n00:00.000 --> 00:02.000\nLine one', '.vtt'), 'Line one');

  assert.equal(classifyLocalMediaFile('talk.mp3')?.kind, 'audio');
  assert.equal(classifyLocalMediaFile('talk.m4a')?.kind, 'audio');
  assert.equal(classifyLocalMediaFile('clip.mp4')?.kind, 'video');
  assert.equal(classifyLocalMediaFile('sub.srt')?.kind, 'transcript');
  assert.equal(classifyLocalMediaFile('malware.exe'), null);
});

test('importLocalMediaAsset 支持 .mp3/.mp4/.srt 并拒绝不支持格式', async () => {
  const db = openTestDb();
  initMediaAssetsTable(db);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'media-import-test-'));
  const uploadTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-upload-src-'));
  try {
    const mp3Src = path.join(uploadTmp, 'u1.tmp');
    fs.writeFileSync(mp3Src, 'mp3-data');
    const mp3Asset = await importLocalMediaAsset({
      db, userId: 'u1', tempFilePath: mp3Src, originalName: 'lecture.mp3', assetsRoot: tmpRoot,
    });
    assert.equal(mp3Asset.kind, 'audio');
    assert.equal(mp3Asset.status, 'ready');
    assert.equal(mp3Asset.hasFile, true);

    const mp4Src = path.join(uploadTmp, 'u2.tmp');
    fs.writeFileSync(mp4Src, 'mp4-data');
    const mp4Asset = await importLocalMediaAsset({
      db, userId: 'u1', tempFilePath: mp4Src, originalName: 'demo.mp4', assetsRoot: tmpRoot,
    });
    assert.equal(mp4Asset.kind, 'video');
    assert.equal(mp4Asset.status, 'ready');

    const srtSrc = path.join(uploadTmp, 'u3.tmp');
    fs.writeFileSync(srtSrc, '1\n00:00:00,000 --> 00:00:03,000\nExecutive strategy requires clarity.');
    const srtAsset = await importLocalMediaAsset({
      db, userId: 'u1', tempFilePath: srtSrc, originalName: 'brief.srt', assetsRoot: tmpRoot,
    });
    assert.equal(srtAsset.kind, 'transcript');
    assert.equal(srtAsset.hasFile, false);
    assert.match(srtAsset.transcriptPreview, /Executive strategy/);

    const badSrc = path.join(uploadTmp, 'u4.tmp');
    fs.writeFileSync(badSrc, 'bad');
    await assert.rejects(
      () => importLocalMediaAsset({ db, userId: 'u1', tempFilePath: badSrc, originalName: 'bad.exe', assetsRoot: tmpRoot }),
      (err) => err.code === 'UNSUPPORTED_FORMAT'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(uploadTmp, { recursive: true, force: true });
  }
});

test('acquireMediaFromUrl YouTube 优先字幕快轨，失败时返回不含运维术语的友好指引', async () => {
  const db = openTestDb();
  initMediaAssetsTable(db);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'media-acq-test-'));
  try {
    const a1 = createMediaAsset(db, {
      userId: 'u1', sourceType: 'youtube_caption', sourceUrl: 'https://www.youtube.com/watch?v=bgvU_5rOyjI',
      title: 'bgvU_5rOyjI', kind: 'transcript', status: 'pending',
    });
    const ok = await acquireMediaFromUrl({
      db, assetId: a1.id, userId: 'u1', url: a1.source_url, mode: 'auto', taskId: 't1', assetsRoot: tmpRoot,
      deps: {
        validateUrl: async () => true,
        tryExtractYoutubeCaptions: async () => ({
          title: 'Leadership Talk',
          durationSec: 120,
          transcriptText: 'Leadership in uncertain markets demands clarity, accountability, and rapid feedback loops.',
        }),
      },
    });
    assert.equal(ok.status, 'ready');
    assert.equal(ok.kind, 'transcript');
    assert.equal(ok.title, 'Leadership Talk');

    const a2 = createMediaAsset(db, {
      userId: 'u1', sourceType: 'youtube_download', sourceUrl: 'https://www.youtube.com/watch?v=bgvU_5rOyjI',
      title: 'bgvU_5rOyjI', kind: 'audio', status: 'pending',
    });
    await assert.rejects(
      () => acquireMediaFromUrl({
        db, assetId: a2.id, userId: 'u1', url: a2.source_url, mode: 'auto', taskId: 't2', assetsRoot: tmpRoot,
        deps: {
          validateUrl: async () => true,
          tryExtractYoutubeCaptions: async () => null,
          downloadMediaFromPlatformUrl: async () => {
            const err = new Error('Sign in to confirm you are not a bot; set YTDLP_COOKIES_FILE');
            err.code = 'PLATFORM_BOT_BLOCKED';
            throw err;
          },
        },
      }),
      (err) => err.code === 'PLATFORM_BOT_BLOCKED'
        && !err.message.includes('YTDLP_COOKIES_FILE')
        && !err.message.includes('YTDLP_PROXY')
    );

    const friendly = mapFriendlyMediaError(new Error('Please set YTDLP_COOKIES_FILE and cookies.txt'));
    assert.ok(!friendly.userMessage.includes('YTDLP_COOKIES_FILE'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dispatchAssetToProcessing 音频透传 keepVideo:true，字幕走提纯回调', async () => {
  const db = openTestDb();
  initMediaAssetsTable(db);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'media-dispatch-test-'));
  try {
    const audioFile = path.join(tmpRoot, 'clip.m4a');
    fs.writeFileSync(audioFile, 'audio-bytes');
    const audioAsset = createMediaAsset(db, {
      userId: 'u1', sourceType: 'local_upload', title: 'clip.m4a', kind: 'audio', status: 'ready', filePath: audioFile,
    });
    const fakeQueue = {
      createTask: (type, name) => ({ id: `${type}_1`, status: 'pending', name }),
      updateTask: () => {},
    };
    let transcribeOpts = null;
    const r1 = await dispatchAssetToProcessing({
      asset: audioAsset, userId: 'u1', language: 'en', taskQueue: fakeQueue,
      startTranscribeTaskImpl: (_id, opts) => { transcribeOpts = opts; },
      processTranscriptImpl: async () => {},
    });
    assert.equal(r1.mode, 'audio');
    assert.equal(transcribeOpts.keepVideo, true);
    assert.equal(transcribeOpts.filePath, audioFile);

    const capAsset = createMediaAsset(db, {
      userId: 'u1', sourceType: 'youtube_caption', title: 'talk', kind: 'transcript', status: 'ready',
      transcriptText: 'Hello executives, welcome to the briefing.',
    });
    let transcriptArg = null;
    const r2 = await dispatchAssetToProcessing({
      asset: capAsset, userId: 'u1', taskQueue: fakeQueue,
      startTranscribeTaskImpl: () => {},
      processTranscriptImpl: async (arg) => { transcriptArg = arg; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(r2.mode, 'transcript');
    assert.equal(transcriptArg.text, 'Hello executives, welcome to the briefing.');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('临时上传/分片/视频目录默认位于 private/ 且 /api/media/upload 包裹 multer JSON 错误', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const dlSrc = fs.readFileSync(path.join(__dirname, '../services/platformVideoDownloader.js'), 'utf8');
  const vtSrc = fs.readFileSync(path.join(__dirname, '../services/videoTranscriber.js'), 'utf8');

  assert.equal(serverSrc.includes("path.join(__dirname, 'public', 'temp_videos')"), false);
  assert.equal(serverSrc.includes("path.join(__dirname, 'public', 'temp_chunks')"), false);
  assert.match(serverSrc, /const uploadDir = process\.env\.TMP_VIDEO_DIR \|\| path\.join\(__dirname, 'private', 'temp_videos'\);/);
  assert.match(serverSrc, /const chunkDir = process\.env\.TMP_CHUNK_DIR \|\| path\.join\(__dirname, 'private', 'temp_chunks'\);/);
  assert.match(serverSrc, /const tempVideoDir = uploadDir;/);
  assert.match(serverSrc, /app\.post\('\/api\/media\/upload'[\s\S]{0,400}errorCode:\s*'UPLOAD_FAILED'/);

  assert.equal(dlSrc.includes('../public/temp_videos'), false);
  assert.match(dlSrc, /path\.join\(__dirname, '\.\.\/private\/temp_videos'\)/);

  assert.equal(vtSrc.includes('../public/temp_videos'), false);
  assert.match(vtSrc, /path\.join\(__dirname, '\.\.\/private\/temp_videos'\)/);
});

test('importTranscriptMediaAsset 支持纯文本/SRT/YouTube json3 入库、过滤非法 URL 并拦截过短正文', () => {
  const db = openTestDb();
  initMediaAssetsTable(db);

  const plain = importTranscriptMediaAsset({
    db,
    userId: 'u1',
    title: 'Keynote Talk',
    text: 'Strategic clarity aligns teams around measurable business outcomes.',
    sourceUrl: 'https://www.youtube.com/watch?v=bgvU_5rOyjI',
    durationSec: 125.6,
    format: 'txt',
    sourceType: 'chrome_extension',
  });
  assert.equal(plain.kind, 'transcript');
  assert.equal(plain.status, 'ready');
  assert.equal(plain.sourceType, 'chrome_extension');
  assert.equal(plain.sourceUrl, 'https://www.youtube.com/watch?v=bgvU_5rOyjI');
  assert.equal(plain.durationSec, 126);

  const srtAsset = importTranscriptMediaAsset({
    db,
    userId: 'u1',
    title: 'SRT Clip',
    text: '1\n00:00:01,000 --> 00:00:04,000\n<i>Execution discipline</i> turns strategy into daily habits.',
    sourceUrl: 'javascript:alert(1)',
    format: 'srt',
    sourceType: 'invalid_source',
  });
  assert.equal(srtAsset.kind, 'transcript');
  assert.equal(srtAsset.sourceUrl, '');
  assert.equal(srtAsset.sourceType, 'chrome_extension');
  assert.equal(srtAsset.transcriptPreview.includes('-->'), false);
  assert.equal(srtAsset.transcriptPreview.includes('<i>'), false);
  assert.equal(srtAsset.transcriptPreview.includes('Execution discipline'), true);

  const json3Payload = JSON.stringify({
    events: [
      { segs: [{ utf8: 'First principles reasoning ' }, { utf8: 'strips away assumptions.' }] },
      { segs: [{ utf8: 'Always verify ground truth directly.' }] },
    ],
  });
  const ytAsset = importTranscriptMediaAsset({
    db,
    userId: 'u1',
    title: 'YT JSON3',
    text: json3Payload,
    format: 'json3',
    sourceType: 'youtube_caption',
  });
  assert.equal(ytAsset.sourceType, 'youtube_caption');
  assert.equal(ytAsset.transcriptPreview.includes('First principles reasoning strips away assumptions.'), true);
  assert.equal(ytAsset.transcriptPreview.includes('Always verify ground truth directly.'), true);

  assert.throws(
    () => importTranscriptMediaAsset({ db, userId: 'u1', title: 'Too Short', text: 'Too short text.' }),
    (err) => err && err.code === 'TRANSCRIPT_TOO_SHORT' && err.statusCode === 400,
  );
});

test('server.js 包含 /api/media/import-transcript 与 /api/materials/chrome-extension.zip 路由契约', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /app\.post\('\/api\/media\/import-transcript'[\s\S]{0,1800}autoProcess === true[\s\S]{0,600}dispatchAssetToProcessing/);
  assert.match(serverSrc, /const CHROME_EXTENSION_FILES = \[[\s\S]{0,300}'manifest\.json'[\s\S]{0,300}'popup\.js'/);
  assert.match(serverSrc, /app\.get\('\/api\/materials\/chrome-extension\.zip'/);
});
