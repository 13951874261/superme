const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDifyCreateByFilePayload,
  uploadFileToDifyDataset,
  resolveMaterialExtractWorkflowKey,
  runDifyWorkflowCollectOutputs,
} = require('../services/difyDatasetUpload');

test('text_model 知识库自动发送 text_model 与 custom 规则（无 parent_mode/subchunk_segmentation）', async () => {
  const calls = [];
  const res = await uploadFileToDifyDataset({
    baseUrl: 'https://dify.example/v1',
    datasetId: 'ds-text',
    datasetKey: 'dataset-test',
    buffer: Buffer.from('# Hello\nworld', 'utf8'),
    fileName: 'hello.md',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (init.method === 'GET') {
        return new Response(JSON.stringify({ id: 'ds-text', doc_form: 'text_model' }), { status: 200 });
      }
      return new Response(JSON.stringify({ document: { id: 'doc-1' }, batch: 'batch-1' }), { status: 200 });
    },
  });

  assert.equal(res.docForm, 'text_model');
  assert.equal(res.documentId, 'doc-1');
  assert.equal(res.batchId, 'batch-1');
  assert.equal(calls.length, 2);
  const payload = JSON.parse(calls[1].body.get('data'));
  assert.equal(payload.doc_form, 'text_model');
  assert.equal(payload.process_rule.mode, 'custom');
  assert.equal(payload.process_rule.rules.parent_mode, undefined);
  assert.equal(payload.process_rule.rules.subchunk_segmentation, undefined);
});

test('hierarchical_model 知识库自动发送 hierarchical_model 与 hierarchical 规则', async () => {
  const payload = buildDifyCreateByFilePayload('hierarchical_model');
  assert.equal(payload.doc_form, 'hierarchical_model');
  assert.equal(payload.process_rule.mode, 'hierarchical');
  assert.equal(payload.process_rule.rules.parent_mode, 'paragraph');
  assert.ok(payload.process_rule.rules.subchunk_segmentation);

  const calls = [];
  const res = await uploadFileToDifyDataset({
    baseUrl: 'https://dify.example/v1',
    datasetId: 'ds-hier',
    datasetKey: 'dataset-test',
    buffer: Buffer.from('# Hello\nworld', 'utf8'),
    fileName: 'hello.md',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (init.method === 'GET') {
        return new Response(JSON.stringify({ id: 'ds-hier', doc_form: 'hierarchical_model' }), { status: 200 });
      }
      return new Response(JSON.stringify({ document: { id: 'doc-2' }, batch: 'batch-2' }), { status: 200 });
    },
  });

  assert.equal(res.docForm, 'hierarchical_model');
  assert.equal(res.documentId, 'doc-2');
  const sent = JSON.parse(calls[1].body.get('data'));
  assert.equal(sent.doc_form, 'hierarchical_model');
  assert.equal(sent.process_rule.mode, 'hierarchical');
});

test('元数据读取失败且首次报 doc_form mismatch (400) 时自动切换模式重试并成功', async () => {
  const postPayloads = [];
  const res = await uploadFileToDifyDataset({
    baseUrl: 'https://dify.example/v1',
    datasetId: 'ds-unknown',
    datasetKey: 'dataset-test',
    buffer: Buffer.from('# Test', 'utf8'),
    fileName: 'test.md',
    preferredDocForm: 'text_model',
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') {
        return new Response('server error', { status: 500 });
      }
      const data = JSON.parse(init.body.get('data'));
      postPayloads.push(data.doc_form);
      if (postPayloads.length === 1) {
        return new Response(JSON.stringify({
          code: 'invalid_param',
          message: 'doc_form is different from the dataset doc_form.',
          status: 400,
        }), { status: 400 });
      }
      return new Response(JSON.stringify({ document: { id: 'doc-3' }, batch: 'batch-3' }), { status: 200 });
    },
  });

  assert.deepEqual(postPayloads, ['text_model', 'hierarchical_model']);
  assert.equal(res.docForm, 'hierarchical_model');
  assert.equal(res.documentId, 'doc-3');
  assert.equal(res.batchId, 'batch-3');
});

test('resolveMaterialExtractWorkflowKey 优先级与禁用 DIFY_VIDEO_WORKFLOW_KEY', () => {
  assert.equal(
    resolveMaterialExtractWorkflowKey({
      DIFY_VIDEO_WORKFLOW_KEY: 'app-video-wrong',
      DIFY_ENGLISH_MASTERY_KEY: 'app-mastery-ok',
    }),
    'app-mastery-ok'
  );
  assert.equal(
    resolveMaterialExtractWorkflowKey({
      DIFY_VIDEO_WORKFLOW_KEY: 'app-video-wrong',
      DIFY_ENGLISH_MASTERY_KEY: 'app-mastery-ok',
      DIFY_MATERIAL_EXTRACT_WORKFLOW_KEY: 'app-dedicated-ok',
    }),
    'app-dedicated-ok'
  );
  assert.equal(
    resolveMaterialExtractWorkflowKey({
      DIFY_VIDEO_WORKFLOW_KEY: 'app-video-wrong',
    }),
    ''
  );
});

test('runDifyWorkflowCollectOutputs 支持跨 chunk SSE workflow_finished、JSON 回退与异常透传', async () => {
  // 1. 跨 chunk SSE 流
  const sseChunks = [
    'data: {"event":"text_chunk","data":{"text":"{\\"words\\":[' ,
    '\\"newspaper\\"]}"}}\n\ndata: {"event":"workflow_finished","data":{"status":"succeeded","outputs":{"result":"{\\"words\\":[\\"newspaper\\"]}","study_material":"# Study"}}}\n\n',
  ];
  const encoder = new TextEncoder();
  let capturedBody;
  const out = await runDifyWorkflowCollectOutputs({
    baseUrl: 'https://dify.example/v1',
    workflowKey: 'app-test',
    inputs: { topic: 'Newspaper', material_text: 'Sample text' },
    user: 'u1',
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      const stream = new ReadableStream({
        start(controller) {
          for (const c of sseChunks) controller.enqueue(encoder.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
  });
  assert.equal(capturedBody.response_mode, 'streaming');
  assert.deepEqual(out, { result: '{"words":["newspaper"]}', study_material: '# Study' });

  // 2. workflow_finished failed 抛错
  await assert.rejects(
    () => runDifyWorkflowCollectOutputs({
      baseUrl: 'https://dify.example/v1',
      workflowKey: 'app-test',
      inputs: { topic: 'Bad' },
      fetchImpl: async () => new Response(
        'data: {"event":"workflow_finished","data":{"status":"failed","error":"boom"}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      ),
    }),
    /boom/
  );

  // 3. 普通 JSON 响应兼容
  const jsonOut = await runDifyWorkflowCollectOutputs({
    baseUrl: 'https://dify.example/v1',
    workflowKey: 'app-test',
    inputs: { topic: 'Json' },
    fetchImpl: async () => new Response(
      JSON.stringify({ data: { status: 'succeeded', outputs: { result: 'ok' } } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    ),
  });
  assert.deepEqual(jsonOut, { result: 'ok' });

  // 4. HTTP 400 错误透传
  await assert.rejects(
    () => runDifyWorkflowCollectOutputs({
      baseUrl: 'https://dify.example/v1',
      workflowKey: 'app-test',
      inputs: { topic: 'Err' },
      fetchImpl: async () => new Response('invalid_param', { status: 400 }),
    }),
    /HTTP 400/
  );
});
