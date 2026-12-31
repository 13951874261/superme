const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');

// 租户上下文：请求内创建的任务自动归属当前登录账号；定时任务等无请求上下文的任务视为系统任务，不对普通账号展示。
const tenantStore = new AsyncLocalStorage();

class InMemoryTaskQueue {
  constructor() {
    this.tasks = new Map();
    this.TTL = 3600 * 1000; // 默认 1 小时过期
    const normalizedDir = __dirname.replace(/\\/g, '/');
    const isProd = process.env.NODE_ENV === 'production'
      || normalizedDir.startsWith('/opt/')
      || normalizedDir.startsWith('/var/www/');
    const defaultDataDir = process.env.SUPER_AGENT_DATA_DIR
      || (isProd ? '/var/lib/super-agent' : path.join(__dirname, '..', 'data'));
    const dataDir = process.env.NODE_ENV === 'test'
      ? fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'super-agent-tasks-'))
      : defaultDataDir;
    this.queuePath = path.join(dataDir, 'tasks.json');
    if (process.env.NODE_ENV === 'test') {
      process.once('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));
    }

    // 确保 data 目录存在（只读文件系统下静默降级为纯内存）
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
    } catch (_) {}

    // 从磁盘恢复任务队列
    this._load();
    this._saveTimer = null;
    this._writing = false;
    this._dirty = false;

    // 定时清理过期任务 (每 10 分钟)
    if (process.env.NODE_ENV !== 'test') {
      this.cleanupInterval = setInterval(() => this.cleanup(), 10 * 60 * 1000);
      this.cleanupInterval.unref?.();
      process.once('beforeExit', () => this.flushSync());
    }
  }

  /**
   * 从磁盘加载任务队列
   */
  _load() {
    try {
      if (fs.existsSync(this.queuePath)) {
        const data = JSON.parse(fs.readFileSync(this.queuePath, 'utf-8'));
        for (const task of data.tasks) {
          // 只恢复非终态任务（pending/running）
          if (task.status === 'pending' || task.status === 'running') {
            // 将其标记为 failed（服务器重启意味着之前的异步任务已中断）
            task.status = 'failed';
            task.error = '服务器重启，任务已中断';
            task.completedAt = Date.now();
          }
          this.tasks.set(task.id, task);
        }
        console.log(`[TaskQueue] 从磁盘恢复 ${this.tasks.size} 个任务`);
      }
    } catch (e) {
      console.error('[TaskQueue] 恢复任务队列失败:', e.message);
    }
  }

  _buildPayload() {
    return JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      tasks: Array.from(this.tasks.values())
    }, null, 2);
  }

  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      const tmpPath = `${this.queuePath}.tmp`;
      fs.writeFileSync(tmpPath, this._buildPayload(), 'utf-8');
      fs.renameSync(tmpPath, this.queuePath);
      this._dirty = false;
    } catch (e) {
      console.error('[TaskQueue] 保存任务队列失败:', e.message);
    }
  }

  async _flushAsync() {
    this._saveTimer = null;
    if (this._writing || !this._dirty) return;
    this._writing = true;
    try {
      while (this._dirty) {
        this._dirty = false;
        const payload = this._buildPayload();
        const tmpPath = `${this.queuePath}.tmp`;
        await fs.promises.writeFile(tmpPath, payload, 'utf-8');
        await fs.promises.rename(tmpPath, this.queuePath);
      }
    } catch (e) {
      console.error('[TaskQueue] 异步保存任务队列失败:', e.message);
    } finally {
      this._writing = false;
    }
  }

  /**
   * 持久化任务队列到磁盘（测试环境同步写盘，生产环境异步去抖原子写盘）
   */
  _save() {
    if (process.env.NODE_ENV === 'test') {
      this.flushSync();
      return;
    }
    this._dirty = true;
    if (!this._saveTimer) {
      this._saveTimer = setTimeout(() => { void this._flushAsync(); }, 150);
      this._saveTimer.unref?.();
    }
  }

  /**
   * 创建一个后台任务
   * @param {string} type 任务类型，如 'tts'
   * @param {string} name 任务名称
   * @returns {object}
   */
  runWithTenant(userId, fn) {
    const uid = String(userId || '').trim();
    return tenantStore.run({ userId: uid || null }, fn);
  }

  currentTenantUserId() {
    return tenantStore.getStore()?.userId || null;
  }

  createTask(type, name, meta = null) {
    const id = `task_${type}_${crypto.randomBytes(8).toString('hex')}`;
    const task = {
      id,
      type,
      name,
      status: 'pending', // 'pending' | 'running' | 'completed' | 'failed'
      progress: 0,
      logs: [`[${new Date().toISOString()}] 任务已创建，等待调度…`],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      result: null,
      error: null
    };
    const isSystem = Boolean(meta && typeof meta === 'object' && meta.system === true);
    const ownerId = (meta && typeof meta === 'object' && meta.userId)
      ? String(meta.userId)
      : (isSystem ? null : this.currentTenantUserId());
    if (ownerId) task.userId = ownerId;
    this.tasks.set(id, task);
    this._save(); // 立即持久化
    return task;
  }

  /**
   * 获取任务详情
   * @param {string} id
   * @returns {object|undefined}
   */
  getTask(id) {
    return this.tasks.get(id);
  }

  /**
   * 更新任务状态和日志
   * @param {string} id
   * @param {object} patch
   */
  updateTask(id, patch) {
    const task = this.tasks.get(id);
    if (!task) return;

    if (patch.logs && Array.isArray(patch.logs)) {
      const timestampedLogs = patch.logs.map(log => `[${new Date().toISOString()}] ${log}`);
      task.logs = [...task.logs, ...timestampedLogs];
      delete patch.logs;
    }

    Object.assign(task, patch);
    task.updatedAt = Date.now();

    // 终态任务标记完成时间
    if (task.status === 'completed' || task.status === 'failed') {
      task.completedAt = Date.now();
    }

    this._save(); // 状态变更时持久化
  }

  /**
   * 清理过期任务（保留终态任务一段时间便于查询）
   */
  cleanup() {
    const now = Date.now();
    let changed = false;
    const toDelete = [];

    for (const [id, task] of this.tasks.entries()) {
      // 终态任务保留 30 分钟（便于前端轮询查到失败原因）
      if (task.status === 'completed' || task.status === 'failed') {
        if (now - (task.completedAt || task.updatedAt) > 30 * 60 * 1000) {
          toDelete.push(id);
        }
      }
      // 待处理/运行中任务超过 2 小时强制终止
      else if (now - task.createdAt > 2 * 60 * 60 * 1000) {
        task.status = 'failed';
        task.error = '任务超时未完成';
        task.completedAt = now;
        changed = true;
      }
    }

    // 批量删除
    for (const id of toDelete) {
      this.tasks.delete(id);
    }

    if (toDelete.length > 0 || changed) {
      this._save();
      console.log(`[TaskQueue] 清理了 ${toDelete.length} 个过期任务，更新了 ${changed ? 1 : 0} 个超时任务`);
    }
  }

  isFinishedStatus(status) {
    return status === 'completed' || status === 'failed';
  }

  isOwnedBy(task, userId) {
    const uid = String(userId || '').trim();
    return Boolean(task && uid && task.userId === uid);
  }

  // 默认拒绝：无 userId 的调用、无归属（历史/系统）任务一律不可见。
  getPublicTasks(userId) {
    return this.getAllTasks().filter((task) => task.type !== 'speaking_scene' && this.isOwnedBy(task, userId));
  }

  getPublicTask(id, userId) {
    const task = this.getTask(id);
    return this.isOwnedBy(task, userId) ? task : undefined;
  }

  deletePublicTask(id, userId) {
    const task = this.getPublicTask(id, userId);
    if (!task) return { ok: false, code: 404 };
    return this.deleteTask(id);
  }

  deleteTask(id) {
    const task = this.tasks.get(id);
    if (!task) return { ok: false, code: 404 };
    if (!this.isFinishedStatus(task.status)) return { ok: false, code: 409, task };
    this.tasks.delete(id);
    this._save();
    return { ok: true, code: 200 };
  }

  clearFinishedTasks(userId) {
    let deleted = 0;
    for (const [id, task] of this.tasks.entries()) {
      if (this.isFinishedStatus(task.status) && task.type !== 'speaking_scene' && this.isOwnedBy(task, userId)) {
        this.tasks.delete(id);
        deleted += 1;
      }
    }
    if (deleted > 0) this._save();
    return { deleted };
  }

  /**
   * 获取所有任务列表（按创建时间逆序）
   */
  getAllTasks() {
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
  }
}

// 单例导出
const taskQueue = new InMemoryTaskQueue();
module.exports = taskQueue;
