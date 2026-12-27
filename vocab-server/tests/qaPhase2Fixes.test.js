const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');

const {
  initHabitsTable,
  isValidHabitDate,
  isValidHabitMonth,
  getHabitsByDate,
  getHabitsByMonth,
  upsertHabits,
} = require('../services/habitsService');
const {
  createRequestLoggerMiddleware,
  sanitizeRequestId,
} = require('../services/requestLogger');
const { resolveDifyEmbedSession } = require('../services/difyEmbedSession');

function openDatabase(filePath) {
  try {
    const Database = require('better-sqlite3');
    return new Database(filePath);
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(filePath);
    db.transaction = (fn) => (...args) => {
      db.exec('BEGIN');
      try {
        const result = fn(...args);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    };
    return db;
  }
}

function createTempDb() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-phase2-'));
  const db = openDatabase(path.join(root, 'test.db'));
  return {
    db,
    cleanup() {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('habitsService: 日期校验、CRUD 与多用户严格隔离', () => {
  const { db, cleanup } = createTempDb();
  try {
    initHabitsTable(db);

    assert.equal(isValidHabitDate('2026.12.27'), true);
    assert.equal(isValidHabitDate('2026-12-27'), false);
    assert.equal(isValidHabitDate('2026.13.01'), false);
    assert.equal(isValidHabitDate('2026.02.30'), false);
    assert.equal(isValidHabitDate(''), false);

    assert.equal(isValidHabitMonth('2026.12'), true);
    assert.equal(isValidHabitMonth('2026.00'), false);
    assert.equal(isValidHabitMonth('2026.13'), false);
    assert.equal(isValidHabitMonth('2026-12'), false);

    // 默认空状态
    assert.deepEqual(getHabitsByDate(db, 'alice', '2026.12.27'), {
      sleep: false,
      diet: false,
      exercise: false,
      goodDeed: false,
    });

    // 保存并更新
    const saved = upsertHabits(db, 'alice', '2026.12.27', {
      sleep: true,
      diet: 1,
      exercise: false,
      goodDeed: true,
    });
    assert.deepEqual(saved, {
      sleep: true,
      diet: true,
      exercise: false,
      goodDeed: true,
    });
    upsertHabits(db, 'alice', '2026.12.05', {
      sleep: false,
      diet: true,
      exercise: true,
      goodDeed: false,
    });
    upsertHabits(db, 'alice', '2026.11.30', {
      sleep: true,
      diet: true,
      exercise: true,
      goodDeed: true,
    });

    // 用户隔离：bob 看不到 alice 的记录
    upsertHabits(db, 'bob', '2026.12.27', {
      sleep: false,
      diet: false,
      exercise: true,
      goodDeed: false,
    });
    assert.deepEqual(getHabitsByDate(db, 'alice', '2026.12.27'), {
      sleep: true,
      diet: true,
      exercise: false,
      goodDeed: true,
    });
    assert.deepEqual(getHabitsByDate(db, 'bob', '2026.12.27'), {
      sleep: false,
      diet: false,
      exercise: true,
      goodDeed: false,
    });

    // 按月查询仅返回对应月份且仅限该用户
    assert.deepEqual(getHabitsByMonth(db, 'alice', '2026.12'), {
      '2026.12.05': { sleep: false, diet: true, exercise: true, goodDeed: false },
      '2026.12.27': { sleep: true, diet: true, exercise: false, goodDeed: true },
    });
    assert.deepEqual(getHabitsByMonth(db, 'bob', '2026.12'), {
      '2026.12.27': { sleep: false, diet: false, exercise: true, goodDeed: false },
    });
  } finally {
    cleanup();
  }
});

test('habits API: GET/PUT 契约、非法参数 400 与 req.auth.userId 隔离', async () => {
  const { db, cleanup } = createTempDb();
  initHabitsTable(db);

  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const getHabitsBlock = serverSrc.slice(
    serverSrc.indexOf("app.get('/api/habits'"),
    serverSrc.indexOf("app.put('/api/habits'")
  );
  assert.ok(getHabitsBlock.includes('req.auth?.userId'), 'GET /api/habits 必须使用 req.auth.userId');
  const globalGateIdx = serverSrc.indexOf("app.use('/api', requireAuth(authService), bindAuthenticatedUser)");
  assert.ok(serverSrc.indexOf("app.get('/api/habits'") > globalGateIdx, 'GET /api/habits 必须在鉴权门禁之后');
  assert.ok(serverSrc.indexOf("app.put('/api/habits'") > globalGateIdx, 'PUT /api/habits 必须在鉴权门禁之后');

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { userId: req.headers['x-test-user'] || 'alice' };
    next();
  });
  app.get('/api/habits', (req, res) => {
    const userId = req.auth?.userId;
    const dateParam = typeof req.query?.date === 'string' ? req.query.date.trim() : undefined;
    const monthParam = typeof req.query?.month === 'string' ? req.query.month.trim() : undefined;
    if (dateParam !== undefined) {
      if (!isValidHabitDate(dateParam)) return res.status(400).json({ success: false, error: 'invalid date' });
      return res.json({ success: true, date: dateParam, habits: getHabitsByDate(db, userId, dateParam) });
    }
    if (monthParam !== undefined) {
      if (!isValidHabitMonth(monthParam)) return res.status(400).json({ success: false, error: 'invalid month' });
      return res.json({ success: true, month: monthParam, items: getHabitsByMonth(db, userId, monthParam) });
    }
    return res.status(400).json({ success: false, error: 'missing param' });
  });
  app.put('/api/habits', (req, res) => {
    const userId = req.auth?.userId;
    const date = typeof req.body?.date === 'string' ? req.body.date.trim() : '';
    if (!isValidHabitDate(date)) return res.status(400).json({ success: false, error: 'invalid date' });
    const habits = req.body?.habits;
    if (!habits || typeof habits !== 'object' || Array.isArray(habits)) {
      return res.status(400).json({ success: false, error: 'invalid habits' });
    }
    return res.json({ success: true, date, habits: upsertHabits(db, userId, date, habits) });
  });

  const srv = await startServer(app);
  try {
    assert.equal((await fetch(`${srv.base}/api/habits`)).status, 400);
    assert.equal((await fetch(`${srv.base}/api/habits?date=2026-12-27`)).status, 400);
    assert.equal((await fetch(`${srv.base}/api/habits?month=2026.15`)).status, 400);

    const badPut = await fetch(`${srv.base}/api/habits`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-27', habits: { sleep: true } }),
    });
    assert.equal(badPut.status, 400);

    // alice 写入时伪造 body.userId=bob，仍只落到 alice
    const putAlice = await fetch(`${srv.base}/api/habits`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({
        userId: 'bob',
        date: '2026.12.27',
        habits: { sleep: true, diet: false, exercise: true, goodDeed: false },
      }),
    });
    assert.equal(putAlice.status, 200);
    assert.deepEqual(await putAlice.json(), {
      success: true,
      date: '2026.12.27',
      habits: { sleep: true, diet: false, exercise: true, goodDeed: false },
    });

    const getBob = await fetch(`${srv.base}/api/habits?date=2026.12.27&userId=alice`, {
      headers: { 'x-test-user': 'bob' },
    });
    assert.equal(getBob.status, 200);
    assert.deepEqual((await getBob.json()).habits, {
      sleep: false,
      diet: false,
      exercise: false,
      goodDeed: false,
    });

    const getMonthAlice = await fetch(`${srv.base}/api/habits?month=2026.12`, {
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(getMonthAlice.status, 200);
    assert.deepEqual(await getMonthAlice.json(), {
      success: true,
      month: '2026.12',
      items: {
        '2026.12.27': { sleep: true, diet: false, exercise: true, goodDeed: false },
      },
    });
  } finally {
    await srv.close();
    cleanup();
  }
});

test('difyEmbedSession: TTL 缓存命中、浅拷贝隔离、renew 失效与 cacheTtlMs=0 绕过', async () => {
  let calls = 0;
  let currentConvId = 'conv-1111';
  const fetchImpl = async (url) => {
    calls++;
    if (url.includes('/api/passport')) {
      return { ok: true, json: async () => ({ access_token: 'tok' }) };
    }
    if (url.includes('/api/conversations')) {
      return {
        ok: true,
        json: async () => ({
          data: currentConvId ? [{ id: currentConvId, updated_at: 100 }] : [],
        }),
      };
    }
    if (url.includes('/api/messages')) {
      return { ok: true, json: async () => ({ data: [{ id: 'm1' }] }) };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const opts = {
    userId: 'cache-user',
    webBaseUrl: 'https://dify.example',
    appCode: 'app-a',
    fetchImpl,
    cacheTtlMs: 120_000,
  };

  const first = await resolveDifyEmbedSession(opts);
  assert.equal(first.conversationId, 'conv-1111');
  const callsAfterFirst = calls;
  assert.ok(callsAfterFirst > 0);

  // 缓存命中，不触发新上游请求，且返回独立对象
  const second = await resolveDifyEmbedSession(opts);
  assert.equal(calls, callsAfterFirst);
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  second.conversationId = 'mutated';

  const third = await resolveDifyEmbedSession(opts);
  assert.equal(third.conversationId, 'conv-1111');
  assert.equal(calls, callsAfterFirst);

  // 不同 appCode 不共享缓存
  await resolveDifyEmbedSession({ ...opts, appCode: 'app-b' });
  assert.ok(calls > callsAfterFirst);
  const callsAfterAppB = calls;

  // renew 清除缓存并触发下次重算
  currentConvId = 'conv-2222';
  const renewed = await resolveDifyEmbedSession({ ...opts, renew: true });
  assert.equal(renewed.reason, 'renew');
  const afterRenew = await resolveDifyEmbedSession(opts);
  assert.equal(afterRenew.conversationId, 'conv-2222');
  assert.ok(calls > callsAfterAppB);

  // cacheTtlMs: 0 绕过缓存
  const beforeBypass = calls;
  await resolveDifyEmbedSession({ ...opts, cacheTtlMs: 0 });
  assert.ok(calls > beforeBypass);

  // no_conversation 也会被短 TTL 缓存
  let emptyCalls = 0;
  const emptyFetch = async (url) => {
    emptyCalls++;
    if (url.includes('/api/passport')) return { ok: true, json: async () => ({ access_token: 'tok' }) };
    return { ok: true, json: async () => ({ data: [] }) };
  };
  const emptyOpts = {
    userId: 'empty-user',
    webBaseUrl: 'https://dify.example',
    appCode: 'app-empty',
    fetchImpl: emptyFetch,
    cacheTtlMs: 20_000,
  };
  const e1 = await resolveDifyEmbedSession(emptyOpts);
  assert.equal(e1.reason, 'no_conversation');
  const emptyAfterFirst = emptyCalls;
  const e2 = await resolveDifyEmbedSession(emptyOpts);
  assert.equal(e2.reason, 'no_conversation');
  assert.equal(emptyCalls, emptyAfterFirst);
});

test('requestLogger: X-Request-Id 透传/生成/清洗，仅记录 /api/ 且不泄露查询串与敏感头', async () => {
  assert.equal(sanitizeRequestId('req_1.2-3'), 'req_1.2-3');
  assert.equal(sanitizeRequestId('bad\r\nid!@#$/test'), 'badidtest');
  assert.equal(sanitizeRequestId('a'.repeat(100)).length, 64);

  const logs = [];
  const app = express();
  app.use(createRequestLoggerMiddleware({ logger: (line) => logs.push(line) }));
  app.use((req, _res, next) => {
    if (req.path.startsWith('/api/private')) {
      req.auth = { userId: 'alice' };
    }
    next();
  });
  app.get('/api/private', (_req, res) => res.json({ ok: true }));
  app.get('/api/public', (_req, res) => res.json({ ok: true }));
  app.get('/index.html', (_req, res) => res.send('ok'));

  const srv = await startServer(app);
  try {
    // 1. 合法 X-Request-Id 原样透传，且不泄露 query string / cookie / auth header
    const r1 = await fetch(`${srv.base}/api/private?token=super-secret-query&foo=bar`, {
      headers: {
        'x-request-id': 'client-rid-123',
        authorization: 'Bearer secret-jwt',
        cookie: 'session=secret-cookie',
      },
    });
    assert.equal(r1.headers.get('x-request-id'), 'client-rid-123');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[HTTP\] rid=client-rid-123 method=GET path=\/api\/private status=200 ms=\d+ user=alice$/);
    assert.equal(logs[0].includes('super-secret-query'), false);
    assert.equal(logs[0].includes('secret-jwt'), false);
    assert.equal(logs[0].includes('secret-cookie'), false);

    // 2. 缺失 X-Request-Id 自动生成 UUID
    const r2 = await fetch(`${srv.base}/api/public`);
    const generatedRid = r2.headers.get('x-request-id');
    assert.match(generatedRid || '', /^[0-9a-f-]{36}$/i);
    assert.equal(logs.length, 2);
    assert.match(logs[1], new RegExp(`^\\[HTTP\\] rid=${generatedRid} method=GET path=/api/public status=200 ms=\\d+ user=-$`));

    // 3. 脏 X-Request-Id 被清洗并截断至 64 位
    const dirtyId = 'x!@#$'.repeat(20);
    const r3 = await fetch(`${srv.base}/api/public`, {
      headers: { 'x-request-id': dirtyId },
    });
    assert.equal(r3.headers.get('x-request-id'), 'x'.repeat(20));

    // 4. 非 /api/ 路径不打印 HTTP 日志
    const r4 = await fetch(`${srv.base}/index.html`);
    assert.equal(r4.status, 200);
    assert.ok(r4.headers.get('x-request-id'));
    assert.equal(logs.length, 3);
  } finally {
    await srv.close();
  }
});

test('server.js: requestLogger 挂载顺序与 daily-pack/today 诚实日志契约', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const loggerIdx = serverSrc.indexOf('app.use(createRequestLoggerMiddleware())');
  const healthIdx = serverSrc.indexOf("app.get('/api/vocab/health'");
  const authIdx = serverSrc.indexOf("app.use('/api/auth'");
  const gateIdx = serverSrc.indexOf("app.use('/api', requireAuth(authService), bindAuthenticatedUser)");
  assert.ok(loggerIdx >= 0 && loggerIdx < healthIdx && healthIdx < authIdx && authIdx < gateIdx, 'requestLogger 必须挂载于 /api/vocab/health、/api/auth 与全局门禁之前');

  assert.ok(
    serverSrc.includes("row && row.status === 'ready' && hasWakeupJson"),
    '仅在 wakeup_json 有效时才记录命中晨间预生成训练包'
  );
  assert.ok(
    serverSrc.includes('[每日唤醒] 今日训练包仅破绽词汇就绪，wakeup 未生成'),
    'ready 但无 wakeup_json 时必须记录诚实日志'
  );
});

test('DELETE /api/training/session: 仅删除当前登录用户数据且校验日期格式', async () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(serverSrc.includes("app.delete('/api/training/session'"));
  const deleteIdx = serverSrc.indexOf("app.delete('/api/training/session'");
  const gateIdx = serverSrc.indexOf("app.use('/api', requireAuth(authService), bindAuthenticatedUser)");
  assert.ok(deleteIdx > gateIdx);

  const { db, cleanup } = createTempDb();
  db.exec(`
    CREATE TABLE training_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      training_date TEXT UNIQUE,
      total_minutes INTEGER DEFAULT 0
    );
    CREATE TABLE training_attempts (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      user_id TEXT
    );
  `);
  db.prepare('INSERT INTO training_sessions (id, user_id, training_date, total_minutes) VALUES (?, ?, ?, ?)').run('s-alice', 'alice', '2026-12-27', 30);
  db.prepare('INSERT INTO training_attempts (id, session_id, user_id) VALUES (?, ?, ?)').run('a-alice', 's-alice', 'alice');
  db.prepare('INSERT INTO training_sessions (id, user_id, training_date, total_minutes) VALUES (?, ?, ?, ?)').run('s-bob', 'bob', '2026-12-26', 15);
  db.prepare('INSERT INTO training_attempts (id, session_id, user_id) VALUES (?, ?, ?)').run('a-bob', 's-bob', 'bob');

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { userId: req.headers['x-test-user'] || 'alice' };
    next();
  });
  app.delete('/api/training/session', (req, res) => {
    const rawDate = typeof req.query?.trainingDate === 'string' && req.query.trainingDate.trim()
      ? req.query.trainingDate.trim()
      : (typeof req.body?.trainingDate === 'string' ? req.body.trainingDate.trim() : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      return res.status(400).json({ success: false, error: 'trainingDate 格式须为 YYYY-MM-DD' });
    }
    const userId = req.auth?.userId;
    const tx = db.transaction((targetDate, targetUserId) => {
      const session = db.prepare('SELECT id FROM training_sessions WHERE training_date = ? AND user_id = ?').get(targetDate, targetUserId);
      if (!session) return { changes: 0 };
      db.prepare('DELETE FROM training_attempts WHERE session_id = ? AND user_id = ?').run(session.id, targetUserId);
      return db.prepare('DELETE FROM training_sessions WHERE id = ? AND user_id = ?').run(session.id, targetUserId);
    });
    const result = tx(rawDate, userId);
    return res.json({ success: true, trainingDate: rawDate, deleted: result.changes > 0 });
  });

  const srv = await startServer(app);
  try {
    // 非法日期 400
    assert.equal((await fetch(`${srv.base}/api/training/session?trainingDate=2026.12.27`, { method: 'DELETE' })).status, 400);
    assert.equal((await fetch(`${srv.base}/api/training/session`, { method: 'DELETE' })).status, 400);

    // alice 无法删除 bob 的 session
    const crossRes = await fetch(`${srv.base}/api/training/session?trainingDate=2026-12-26`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(crossRes.status, 200);
    assert.deepEqual(await crossRes.json(), { success: true, trainingDate: '2026-12-26', deleted: false });
    assert.equal(db.prepare('SELECT count(*) AS n FROM training_sessions WHERE id = ?').get('s-bob').n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM training_attempts WHERE id = ?').get('a-bob').n, 1);

    // alice 通过 body 删除自己的 session 及其 attempts
    const ownRes = await fetch(`${srv.base}/api/training/session`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ trainingDate: '2026-12-27' }),
    });
    assert.equal(ownRes.status, 200);
    assert.deepEqual(await ownRes.json(), { success: true, trainingDate: '2026-12-27', deleted: true });
    assert.equal(db.prepare('SELECT count(*) AS n FROM training_sessions WHERE id = ?').get('s-alice').n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM training_attempts WHERE id = ?').get('a-alice').n, 0);

    // 重复删除返回 deleted: false
    const againRes = await fetch(`${srv.base}/api/training/session?trainingDate=2026-12-27`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'alice' },
    });
    assert.deepEqual(await againRes.json(), { success: true, trainingDate: '2026-12-27', deleted: false });
  } finally {
    await srv.close();
    cleanup();
  }
});
