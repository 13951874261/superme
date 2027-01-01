function sanitizeUpstreamErrorMessage(raw, fallback = '上游智能服务暂时不可用，请稍后重试') {
  const text = String(raw instanceof Error ? raw.message : raw ?? '').trim();
  if (!text) return fallback;

  const isStackOrInternal = /Traceback \(most recent call last\)|PluginInvokeError|\?{4,}|Unexpected end of JSON input|LLM did not return JSON|SyntaxError/i.test(text);
  const isRateLimit = /\b429\b|usage limit|rate limit/i.test(text);
  const isAuth = /\b401\b|API key required|unauthorized|invalid_api_key/i.test(text);
  const isJsonErr = /Unexpected end of JSON input|LLM did not return JSON|SyntaxError|\bJSON\b/i.test(text);

  if (isStackOrInternal) {
    if (isRateLimit) return '智能服务当前触发额度限流，请稍后重试';
    if (isAuth) return '上游模型鉴权异常，请联系管理员检查服务配置';
    if (isJsonErr) return '智能服务返回格式异常，请稍后重试';
    return fallback;
  }
  if (isRateLimit && text.length > 80) return '智能服务当前触发额度限流，请稍后重试';
  if (isAuth && text.length > 80) return '上游模型鉴权异常，请联系管理员检查服务配置';
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}

function assertDifyWorkflowSucceeded(data, label = '工作流') {
  const status = data?.data?.status || data?.status || '';
  const event = data?.event || '';
  if (status === 'failed' || event === 'error') {
    const rawErr = data?.data?.error || data?.message || data?.error || '';
    const err = new Error(sanitizeUpstreamErrorMessage(rawErr, `${label}执行失败，请稍后重试`));
    err.statusCode = 502;
    err.errorCode = 'DIFY_WORKFLOW_FAILED';
    err.rawUpstreamError = String(rawErr).slice(0, 300);
    throw err;
  }
  return data;
}

function safeJsonParse(raw, fallback = null) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

/**
 * 解析单行 Dify chat-messages SSE 事件，仅从真正的输出事件收集正文，
 * 严禁从未限定 event 的 node_finished(Start 节点入参) 回填 finalAnswer。
 */
function createDifyStreamAnswerCollector({ mergeAnswer }) {
  let finalAnswer = '';
  let streamError = '';

  const merge = (chunk) => {
    if (typeof chunk === 'string' && chunk) {
      finalAnswer = mergeAnswer(finalAnswer, chunk);
    }
  };

  const processLine = (line) => {
    if (!line || !line.startsWith('data: ')) return;
    const dataStr = line.slice(6).trim();
    if (dataStr === '[DONE]') return;
    try {
      const parsed = JSON.parse(dataStr);
      const event = parsed.event;
      if (event === 'error') {
        streamError = String(parsed.message || parsed.error || 'Dify stream error');
        return;
      }
      if (typeof parsed.answer === 'string' && parsed.answer) {
        merge(parsed.answer);
      }
      if ((event === 'message' || event === 'agent_message') && parsed.answer) {
        merge(parsed.answer);
      }
      if (event === 'message_end' && parsed.data?.outputs?.answer) {
        merge(parsed.data.outputs.answer);
      }
      if (event === 'workflow_finished') {
        if (parsed.data?.status === 'failed') {
          streamError = String(parsed.data?.error || 'Dify workflow failed');
          return;
        }
        const out = parsed.data?.outputs;
        if (out && typeof out === 'object') {
          const finished = out.answer ?? out.result ?? out.text ?? out.content ?? out.listening_material_preview;
          if (typeof finished === 'string' && finished.trim()) {
            merge(finished);
          }
        }
      }
      if (event === 'text_chunk' && parsed.data?.text) {
        merge(parsed.data.text);
      }
    } catch (_) {}
  };

  const finalize = () => {
    const trimmed = finalAnswer.trim();
    if (!trimmed && streamError) {
      const err = new Error(sanitizeUpstreamErrorMessage(streamError, '智能生成流执行失败，请稍后重试'));
      err.statusCode = 502;
      err.errorCode = 'DIFY_STREAM_FAILED';
      err.rawUpstreamError = streamError.slice(0, 300);
      throw err;
    }
    return trimmed;
  };

  return { processLine, finalize, getError: () => streamError };
}

const DIFY_ALLOWED_GENRES = new Set(['news', 'podcast', 'meeting', 'reading']);

function mapGenreToDify(genre) {
  const g = String(genre || '').trim().toLowerCase();
  if (DIFY_ALLOWED_GENRES.has(g)) return g;
  if (g === 'email' || g === 'report') return 'reading';
  if (g === 'negotiation' || g === 'presentation') return 'meeting';
  return 'meeting';
}

module.exports = {
  sanitizeUpstreamErrorMessage,
  assertDifyWorkflowSucceeded,
  safeJsonParse,
  createDifyStreamAnswerCollector,
  mapGenreToDify,
};
