import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireMedia,
  getChromeExtensionDownloadUrl,
  isSupportedLocalMediaFile,
  processMediaAsset,
  uploadLocalMedia,
  CHUNK_SIZE_BYTES,
} from './mediaAPI';

test('isSupportedLocalMediaFile 放行音视频与字幕并拒绝无关格式', () => {
  assert.equal(isSupportedLocalMediaFile({ name: 'talk.mp3', type: 'audio/mpeg' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'talk.m4a', type: '' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'talk.wav', type: 'audio/wav' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'clip.mp4', type: 'video/mp4' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'sub.srt', type: '' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'sub.vtt', type: 'text/vtt' }), true);
  assert.equal(isSupportedLocalMediaFile({ name: 'bad.exe', type: 'application/octet-stream' }), false);
  assert.equal(isSupportedLocalMediaFile({ name: 'doc.pdf', type: 'application/pdf' }), false);
});

test('acquireMedia 与 processMediaAsset 发起正确请求契约', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: any }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(input).endsWith('/api/media/acquire')) {
      return new Response(JSON.stringify({
        success: true,
        taskId: 'task_1',
        asset: { assetId: 'asset_1', status: 'pending', kind: 'audio', title: 'demo' },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, taskId: 'task_2', status: 'pending', mode: 'transcript' }), { status: 200 });
  };
  try {
    const acq = await acquireMedia({ url: 'https://www.youtube.com/watch?v=bgvU_5rOyjI', mode: 'auto' });
    assert.equal(acq.taskId, 'task_1');
    assert.deepEqual(calls[0].body, {
      url: 'https://www.youtube.com/watch?v=bgvU_5rOyjI',
      mode: 'auto',
      title: '',
    });

    const proc = await processMediaAsset('asset_1', { language: 'en', topic: 'Leadership' });
    assert.equal(proc.taskId, 'task_2');
    assert.equal(proc.mode, 'transcript');
    assert.equal(calls[1].url, '/api/media/assets/asset_1/process');
    assert.deepEqual(calls[1].body, { language: 'en', topic: 'Leadership' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uploadLocalMedia 小文件直传，大文件自动分片合并', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const u = String(input);
    urls.push(u);
    if (u.endsWith('/api/media/upload') || u.endsWith('/api/media/merge-chunks')) {
      return new Response(JSON.stringify({
        success: true,
        asset: { assetId: 'asset_up', status: 'ready', kind: 'audio', title: 'audio.mp3' },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  try {
    const small = new File(['small-mp3'], 'small.mp3', { type: 'audio/mpeg' });
    const a1 = await uploadLocalMedia(small);
    assert.equal(a1.assetId, 'asset_up');
    assert.deepEqual(urls, ['/api/media/upload']);

    urls.length = 0;
    const big = new File([new Uint8Array(26 * 1024 * 1024)], 'big.m4a', { type: 'audio/mp4' });
    const expectedChunks = Math.ceil(big.size / CHUNK_SIZE_BYTES);
    const a2 = await uploadLocalMedia(big);
    assert.equal(a2.assetId, 'asset_up');
    assert.equal(urls.filter((u) => u.endsWith('/api/materials/upload-chunk')).length, expectedChunks);
    assert.equal(urls.at(-1), '/api/media/merge-chunks');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getChromeExtensionDownloadUrl 返回后端插件包下载地址', () => {
  assert.equal(getChromeExtensionDownloadUrl().endsWith('/api/materials/chrome-extension.zip'), true);
});
