const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function openDatabase(filePath) {
  try {
    const Database = require('better-sqlite3');
    return new Database(filePath);
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(filePath);
  }
}

const {
  initAestheticsPushTables,
  createService: createAestheticsPushService,
  pickFallback,
  dedupeAvoidTopics,
  FALLBACK_SCENARIOS,
} = require('../services/aestheticsPushService');
const {
  initGameTheorySessionTables,
  createGameTheorySessionService,
} = require('../services/gameTheorySessionService');

test('P3-4: pickFallback 与 aestheticsPushService 在兜底池耗尽后按真 LRU 轮换', async () => {
  assert.ok(FALLBACK_SCENARIOS.length >= 12, '预期至少 12 条审美兜底场景');
  const firstKey = FALLBACK_SCENARIOS[0].dedupe_key;
  const secondKey = FALLBACK_SCENARIOS[1].dedupe_key;
  const reversedKeys = [...FALLBACK_SCENARIOS].reverse().map((s) => s.dedupe_key);
  assert.equal(pickFallback(reversedKeys).dedupe_key, firstKey, '全部出现过时应选中下标最大（最久未推送）的第 1 条');

  // 模拟 recentKeys 中第 1 条刚重新出现过（下标为 0），则下一次应轮换到第 2 条而非死循环第 1 条
  const afterRepeat = [firstKey, ...reversedKeys];
  assert.equal(pickFallback(afterRepeat).dedupe_key, secondKey, '第 1 条刚推送后应轮换到第 2 条');

  // 端到端通过 SQLite 验证连续 N+2 次调用
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-aesthetics-lru-'));
  const db = openDatabase(path.join(root, 'test.db'));
  try {
    initAestheticsPushTables(db);
    const service = createAestheticsPushService({ db, apiKey: '', baseUrl: '', swr: true });
    const seen = [];
    const total = FALLBACK_SCENARIOS.length;
    // 确保时间戳严格递增以便 ORDER BY created_at DESC 稳定
    for (let i = 0; i < total + 2; i += 1) {
      const res = await service.getDailyPush({ userId: 'u-lru' });
      seen.push(res.dedupe_key);
      // 显式调整刚写入记录的 created_at，避免同毫秒导致顺序不稳定
      const latest = db.prepare('SELECT id FROM daily_aesthetics_pushes ORDER BY rowid DESC LIMIT 1').get();
      db.prepare('UPDATE daily_aesthetics_pushes SET created_at = ? WHERE id = ?').run(1_000_000 + i * 1000, latest.id);
    }
    assert.equal(new Set(seen.slice(0, total)).size, total, '前 N 次应覆盖全部 N 条兜底且不重复');
    assert.equal(seen[total], seen[0], '第 N+1 次应回到最久未推送的第 1 条');
    assert.equal(seen[total + 1], seen[1], '第 N+2 次应继续轮换到第 2 条，绝不死锁');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3-5: gameTheorySessionService.deleteSession 与 cleanupStaleDrafts 租户校验与级联清理', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-gt-draft-'));
  const db = openDatabase(path.join(root, 'test.db'));
  try {
    initGameTheorySessionTables(db);
    const service = createGameTheorySessionService({
      db,
      baseUrl: 'http://127.0.0.1:0',
      keys: { round: '', summary: '', review: '' },
    });

    const now = Date.now();
    const oldMs = now - 25 * 60 * 60 * 1000;
    const freshMs = now - 2 * 60 * 60 * 1000;

    const insertSession = (id, userId, status, currentRound, updatedAt) => {
      db.prepare(`
        INSERT INTO game_theory_sessions (
          id, user_id, title, scene_type, game_model, source_type, scenario,
          psyche_mode, channel, status, current_round, max_rounds, max_minutes,
          created_at, updated_at, config_json, state_json
        ) VALUES (?, ?, ?, 'corp_clash', 'prisoner_dilemma', 'guided_simulation', '测试场景',
          'evidence_bound', 'text', ?, ?, 12, 30, ?, ?, '{}', '{}')
      `).run(id, userId, `title-${id}`, status, currentRound, updatedAt, updatedAt);
      db.prepare(`
        INSERT INTO game_theory_session_roles (
          id, session_id, role_name, position, hierarchy_level, stance, interest, hidden_motive, is_user, sort_order, created_at
        ) VALUES (?, ?, '我方', '总监', 'middle', '稳健', '推进', '', 1, 0, ?)
      `).run(`${id}_r1`, id, updatedAt);
      db.prepare(`
        INSERT INTO game_theory_session_rounds (
          session_id, round_no, user_input, input_source, role_replies_json, light_signals_json, need_checkpoint, created_at
        ) VALUES (?, 1, '开局测试', 'text', '[]', '[]', 0, ?)
      `).run(id, updatedAt);
    };

    // 1. 不存在 -> 404
    assert.throws(
      () => service.deleteSession('missing-id', 'alice'),
      (err) => err.statusCode === 404,
    );

    // 2. 跨账号删除 -> 403 且不删数据
    insertSession('s-alice-owned', 'alice', 'draft', 0, freshMs);
    assert.throws(
      () => service.deleteSession('s-alice-owned', 'bob'),
      (err) => err.statusCode === 403,
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_sessions WHERE id = ?').get('s-alice-owned').n, 1);

    // 3. 本人删除 -> 成功且级联清除子表
    const delRes = service.deleteSession('s-alice-owned', 'alice');
    assert.deepEqual(delRes, { deleted: true, session_id: 's-alice-owned' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_sessions WHERE id = ?').get('s-alice-owned').n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_session_roles WHERE session_id = ?').get('s-alice-owned').n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_session_rounds WHERE session_id = ?').get('s-alice-owned').n, 0);

    // 4. 清理超过 24h 且 current_round=0 的 draft，保留其他所有状态
    insertSession('s-stale-draft', 'alice', 'draft', 0, oldMs);
    insertSession('s-fresh-draft', 'alice', 'draft', 0, freshMs);
    insertSession('s-old-draft-played', 'alice', 'draft', 1, oldMs);
    insertSession('s-old-active', 'alice', 'active', 0, oldMs);
    insertSession('s-old-paused', 'alice', 'paused', 2, oldMs);
    insertSession('s-old-completed', 'alice', 'completed', 3, oldMs);

    const cleanRes = service.cleanupStaleDrafts({ now });
    assert.equal(cleanRes.deleted, 1);
    assert.deepEqual(cleanRes.ids, ['s-stale-draft']);
    const remaining = db.prepare('SELECT id FROM game_theory_sessions ORDER BY id ASC').all().map((r) => r.id);
    assert.deepEqual(remaining, [
      's-fresh-draft',
      's-old-active',
      's-old-completed',
      's-old-draft-played',
      's-old-paused',
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_session_roles WHERE session_id = ?').get('s-stale-draft').n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM game_theory_session_rounds WHERE session_id = ?').get('s-stale-draft').n, 0);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3-5 & P3-6: server.js 已注册 DELETE session 路由且 CLI 登录令牌文案已对齐', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSrc, /app\.delete\('\/api\/game-theory\/session\/:sessionId'/);
  assert.match(serverSrc, /gameTheorySession\.deleteSession\(req\.params\.sessionId,\s*userId\)/);

  const inviteSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'invite-account.js'), 'utf8');
  assert.doesNotMatch(inviteSrc, /邀请令牌（仅显示一次）/);
  const matches = inviteSrc.match(/登录令牌（明文仅显示一次，可重复登录）/g) || [];
  assert.equal(matches.length, 2, 'add 与 reissue 两处文案均需更新');
});

test('方案1: dedupeAvoidTopics 无损去重保留顺序且绝不截断超长唯一列表', () => {
  const duped = ['fallback-dinner', 'fallback-golf', 'fallback-dinner', '', '  ', 'fallback-opera', 'fallback-golf'];
  assert.deepEqual(dedupeAvoidTopics(duped), ['fallback-dinner', 'fallback-golf', 'fallback-opera']);

  const fortyLongKeys = Array.from({ length: 40 }, (_, i) => `executive-cultural-diplomacy-scenario-slug-${String(i + 1).padStart(2, '0')}`);
  const joined = dedupeAvoidTopics([...fortyLongKeys, ...fortyLongKeys.slice(0, 10)]).join(', ');
  assert.equal(dedupeAvoidTopics([...fortyLongKeys, ...fortyLongKeys]).length, 40);
  assert.ok(joined.length > 1500, '超过 1500 字符仍应完整保留，绝不截断');
  assert.ok(joined.includes(fortyLongKeys[39]), '末项 key 必须完整保留');
});
