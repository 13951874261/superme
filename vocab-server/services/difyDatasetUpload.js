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

module.exports = {
  buildDifyCreateByFilePayload,
  resolveDatasetDocForm,
  uploadFileToDifyDataset,
  isDocFormMismatchError,
};
