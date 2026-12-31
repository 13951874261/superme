const defaultTaskQueue = require('./taskQueue');
const { sanitizeUpstreamErrorMessage } = require('./difyResponseGuard');

function isAsyncAiReceiptEnabled() {
  return process.env.ENABLE_AI_ASYNC_RECEIPT !== '0';
}

function shouldRunAsyncAiTask(req) {
  if (!isAsyncAiReceiptEnabled()) return false;
  if (req?.body?.sync === true || req?.body?.async === false) return false;
  if (req?.body?.async === true) return true;
  if (String(req?.query?.async || '') === '1') return true;
  if (String(req?.headers?.['x-prefer-async'] || '') === '1') return true;
  return Boolean(req?.auth?.userId);
}

function enqueueAiTask(req, res, {
  taskType = 'ai_task',
  taskName = '智能分析任务',
  runner,
  taskQueue = defaultTaskQueue,
  fallbackError = '智能服务暂时不可用，请稍后重试',
} = {}) {
  if (typeof runner !== 'function') {
    throw new TypeError('enqueueAiTask requires runner function');
  }
  const userId = String(req?.auth?.userId || req?.body?.userId || 'default-user').trim() || 'default-user';
  const task = taskQueue.createTask(taskType, taskName, { userId });

  setImmediate(() => {
    void (async () => {
      try {
        taskQueue.updateTask(task.id, {
          status: 'running',
          progress: 15,
          logs: ['任务已调度，正在调用智能引擎…'],
        });
        const payload = await runner();
        taskQueue.updateTask(task.id, {
          status: 'completed',
          progress: 100,
          result: payload,
          logs: ['分析完成'],
        });
      } catch (err) {
        const safeError = sanitizeUpstreamErrorMessage(err?.message, fallbackError);
        const patch = {
          status: 'failed',
          progress: 100,
          error: safeError,
          logs: [`任务失败：${safeError}`],
        };
        if (err?.errorCode) patch.errorCode = err.errorCode;
        if (err?.statusCode) patch.statusCode = err.statusCode;
        if (err?.retryAfterSec) patch.retryAfterSec = err.retryAfterSec;
        taskQueue.updateTask(task.id, patch);
      }
    })();
  });

  return res.status(202).json({
    success: true,
    accepted: true,
    status: 'pending',
    taskId: task.id,
    taskType,
  });
}

module.exports = {
  isAsyncAiReceiptEnabled,
  shouldRunAsyncAiTask,
  enqueueAiTask,
};
