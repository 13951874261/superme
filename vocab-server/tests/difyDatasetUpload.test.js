const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDifyCreateByFilePayload,
  uploadFileToDifyDataset,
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
