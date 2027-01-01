const VALID_DOC_FORMS = new Set(['text_model', 'hierarchical_model', 'qa_model']);

/**
 * 构造匹配 Dify 知识库 doc_form 的 create_by_file data 参数。
 * @param {string} docForm
 */
function buildDifyCreateByFilePayload(docForm) {
  const normalized = VALID_DOC_FORMS.has(docForm) ? docForm : 'text_model';
  if (normalized === 'hierarchical_model') {
    return {
      indexing_technique: 'high_quality',
      doc_form: 'hierarchical_model',
      process_rule: {
        mode: 'hierarchical',
        rules: {
          pre_processing_rules: [
            { id: 'remove_extra_spaces', enabled: true },
            { id: 'remove_urls_emails', enabled: false },
          ],
          parent_mode: 'paragraph',
          segmentation: {
            separator: '\\n',
            max_tokens: 1000,
          },
          subchunk_segmentation: {
            separator: '\\n',
            max_tokens: 200,
          },
        },
      },
    };
  }
  return {
    indexing_technique: 'high_quality',
    doc_form: normalized,
    process_rule: {
      mode: 'custom',
      rules: {
        pre_processing_rules: [
          { id: 'remove_extra_spaces', enabled: true },
          { id: 'remove_urls_emails', enabled: false },
        ],
        segmentation: {
          separator: '\\n',
          max_tokens: 1000,
        },
      },
    },
  };
}

/**
 * 查询 Dify 知识库元数据获取其 doc_form；读取失败或为 null 时回退 preferredDocForm。
 */
async function resolveDatasetDocForm({
  baseUrl,
  datasetId,
  datasetKey,
  preferredDocForm = 'text_model',
  fetchImpl = fetch,
}) {
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');
  try {
    const res = await fetchImpl(`${cleanBase}/datasets/${datasetId}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${datasetKey}` },
    });
    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      if (data && VALID_DOC_FORMS.has(data.doc_form)) {
        return data.doc_form;
      }
    }
  } catch {
    // 忽略元数据查询异常，回退到 preferredDocForm
  }
  return VALID_DOC_FORMS.has(preferredDocForm) ? preferredDocForm : 'text_model';
}

function isDocFormMismatchError(status, errText) {
  return Number(status) === 400 && /doc_form is different from the dataset doc_form/i.test(String(errText || ''));
}

/**
 * 向 Dify 知识库上传文件：自动对齐 dataset 的 doc_form；
 * 若元数据不可用且首次返回 doc_form 不匹配（400），自动切换另一模式重试一次。
 */
async function uploadFileToDifyDataset({
  baseUrl,
  datasetId,
  datasetKey,
  buffer,
  fileName,
  mimeType = 'application/octet-stream',
  preferredDocForm = 'text_model',
  errorPrefix = 'Dify 文件上传失败',
  fetchImpl = fetch,
}) {
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');
  const primaryDocForm = await resolveDatasetDocForm({
    baseUrl: cleanBase,
    datasetId,
    datasetKey,
    preferredDocForm,
    fetchImpl,
  });

  const alternateDocForm = primaryDocForm === 'hierarchical_model' ? 'text_model' : 'hierarchical_model';
  const attempts = [primaryDocForm, alternateDocForm];
  let lastErrText = '';

  for (let i = 0; i < attempts.length; i += 1) {
    const docForm = attempts[i];
    const blob = new Blob([buffer], { type: mimeType });
    const formData = new FormData();
    formData.append('file', blob, fileName);
    formData.append('data', JSON.stringify(buildDifyCreateByFilePayload(docForm)));

    const uploadResponse = await fetchImpl(`${cleanBase}/datasets/${datasetId}/document/create_by_file`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${datasetKey}` },
      body: formData,
    });

    if (uploadResponse.ok) {
      const uploadData = await uploadResponse.json();
      return {
        uploadData,
        documentId: uploadData.document?.id,
        batchId: uploadData.batch,
        docForm,
      };
    }

    lastErrText = await uploadResponse.text();
    if (i === 0 && isDocFormMismatchError(uploadResponse.status, lastErrText)) {
      continue;
    }
    throw new Error(`${errorPrefix}: ${lastErrText}`);
  }

  throw new Error(`${errorPrefix}: ${lastErrText}`);
}

/**
 * 解析材料提纯工作流密钥：
 * 严禁回退到 DIFY_VIDEO_WORKFLOW_KEY（音视频转字幕工作流，必填 audio_file）或已失效硬编码 Key。
 */
function resolveMaterialExtractWorkflowKey(env = process.env) {
  const dedicated = env.DIFY_MATERIAL_EXTRACT_WORKFLOW_KEY ? String(env.DIFY_MATERIAL_EXTRACT_WORKFLOW_KEY).trim() : '';
  if (dedicated) return dedicated;
  const mastery = env.DIFY_ENGLISH_MASTERY_KEY ? String(env.DIFY_ENGLISH_MASTERY_KEY).trim() : '';
  return mastery;
}

/**
 * 调用 Dify workflow（默认 streaming 模式，规避 100s 阻塞超时），
 * 收集 workflow_finished.data.outputs（兼容普通 JSON 与跨 chunk SSE 行）。
 */
async function runDifyWorkflowCollectOutputs({
  baseUrl,
  workflowKey,
  inputs,
  user = 'system',
  timeoutMs = 600_000,
  errorPrefix = '提纯工作流失败',
  fetchImpl = fetch,
}) {
  if (!String(workflowKey || '').trim()) {
    throw new Error(`${errorPrefix}: 缺少工作流密钥 DIFY_ENGLISH_MASTERY_KEY`);
  }
  const cleanBase = String(baseUrl || '').replace(/\/$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${cleanBase}/workflows/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${workflowKey}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      body: JSON.stringify({
        inputs: inputs || {},
        response_mode: 'streaming',
        user: user || 'system',
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`${errorPrefix} (HTTP ${response.status}): ${String(errText || '').substring(0, 300)}`);
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const isSse = contentType.includes('text/event-stream');

    if (!isSse && !response.body?.getReader) {
      const json = await response.json().catch(() => ({}));
      if (json?.data?.status === 'failed') {
        throw new Error(`${errorPrefix}: ${json.data.error || 'workflow failed'}`);
      }
      return json?.data?.outputs || json?.outputs || {};
    }

    if (!isSse && response.body?.getReader) {
      const text = await response.text();
      if (!text.trim().startsWith('data:')) {
        let json = {};
        try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
        if (json?.data?.status === 'failed') {
          throw new Error(`${errorPrefix}: ${json.data.error || 'workflow failed'}`);
        }
        return json?.data?.outputs || json?.outputs || {};
      }
      return parseDifyWorkflowSseText(text, errorPrefix);
    }

    if (!response.body?.getReader) {
      const text = await response.text();
      return parseDifyWorkflowSseText(text, errorPrefix);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const state = { outputs: null, chunkText: '' };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        handleDifyWorkflowSseLine(buffer.slice(0, nl).trim(), state, errorPrefix);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      handleDifyWorkflowSseLine(buffer.trim(), state, errorPrefix);
    }

    if (state.outputs && typeof state.outputs === 'object') {
      return state.outputs;
    }
    if (state.chunkText.trim()) {
      return { text: state.chunkText };
    }
    return {};
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`${errorPrefix}: 执行超时 (${timeoutMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function handleDifyWorkflowSseLine(line, state, errorPrefix) {
  if (!line || !line.startsWith('data:')) return;
  const raw = line.slice(5).trim();
  if (!raw || raw === '[DONE]') return;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const event = parsed.event;
  if (event === 'error') {
    throw new Error(`${errorPrefix}: ${parsed.message || parsed.code || 'stream error'}`);
  }
  if (event === 'text_chunk' && typeof parsed.data?.text === 'string') {
    state.chunkText += parsed.data.text;
  }
  if (event === 'workflow_finished') {
    if (parsed.data?.status === 'failed') {
      throw new Error(`${errorPrefix}: ${parsed.data.error || 'workflow failed'}`);
    }
    if (parsed.data?.outputs && typeof parsed.data.outputs === 'object') {
      state.outputs = parsed.data.outputs;
    }
  }
}

function parseDifyWorkflowSseText(text, errorPrefix) {
  const state = { outputs: null, chunkText: '' };
  for (const line of String(text || '').split(/\r?\n/)) {
    handleDifyWorkflowSseLine(line.trim(), state, errorPrefix);
  }
  if (state.outputs && typeof state.outputs === 'object') return state.outputs;
  if (state.chunkText.trim()) return { text: state.chunkText };
  return {};
}

module.exports = {
  buildDifyCreateByFilePayload,
  resolveDatasetDocForm,
  uploadFileToDifyDataset,
  isDocFormMismatchError,
  resolveMaterialExtractWorkflowKey,
  runDifyWorkflowCollectOutputs,
};
