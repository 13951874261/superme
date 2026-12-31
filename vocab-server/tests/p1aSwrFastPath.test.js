process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const casePushService = require('../services/gameTheoryCasePushService');
const aestheticsPushService = require('../services/aestheticsPushService');
const readMaterialCacheService = require('../services/readMaterialCacheService');
const taskQueue = require('../services/taskQueue');

function openDb() {
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(':memory:');
  }
}

const VALID_CASE_BG = [
  '你是亚太区财务总监，向CEO汇报并列席董事会治理委员会。',
  '周五闭门会前两小时，审计负责人突然发来跨境采购合规核查函，直指大客户VP主导的三项框架合同存在关联报价偏差，并要求在会前对账确认签字口径。',
  '董事长要求你在会上当场表态是否启动冻结条款，CEO希望压住消息先保季度并表，投资人代表在走廊反复追问现金流敞口，法务总监只将完整附件发给了部分董事，秘书催促你尽快确认发言提纲。',
  '下属财务经理担心签字担责已开始整理交接清单，同级业务线总监和同事则私下试探你的站队风向。',
  '你的每一句陈述都会被写入会后纪要：若当场揭露细节，将引爆高层公开撕裂并危及亚太团队编制与年度预算；若模糊背书，下周外部审计一旦坐实，你将作为主经办人承担直接问责风险。',
  '此时会议室门已经打开，倒计时只剩十分钟，CFO与VP的口径完全对立，法务态度暧昧，外部审计师已在楼下等待签收确认。',
  '你必须在证据并不完整的局面下决定发言边界与证据留痕方式，既守住数字底线，又避免成为派系对撞中的唯一牺牲品。',
  '各方利益紧密咬合，任何口头承诺都可能在周一纪要中被改写，投资人代表的耐心也已接近临界点，下属团队正在会议室外等待你的最终决定。',
].join('');

const VALID_MATERIAL = '甲方某企业与乙方法务发生冲突。\n1. 预算100万元。\n2. 周期30天。\n3. 风险率20%。\n' + '内容'.repeat(800);

function makeValidScenario(id, title) {
  return {
    scenario_id: id,
    dedupe_key: id,
    category: 'aesthetics',
    title,
    type: '高端商务社交',
    description: '先观察现场秩序与主宾动线，再以克制的细节切入对话。',
    background: '闭门晚宴前的鸡尾酒寒暄窗口仅有十五分钟，赞助方、馆长与资深藏家错落站位，需要在不打断他人的前提下完成自然破冰。',
    rules: [
      '先站在侧前方留出半步社交距离',
      '以光线或陈列细节作为开场白',
      '不主动打听对方预算与私人日程',
      '接话前保留两秒停顿表示倾听',
      '转场时轻声致谢并让出通道',
    ],
    temper: '语速放缓、音量克制，将注意力放在对方所谈之物而非自身资历。',
    dialogue_example: '「这组暖灯把釉面的层次抬了起来，我很好奇您刚才在入口停留最久的是哪一件。」',
    traps: [
      '当众谈论拍卖成交价',
      '打断主宾与藏家的对话',
      '连问三句不留停顿',
    ],
    practice_task: '下次出席小型展厅社交，只练一个细节观察和一个开放问题。',
    difficulty: 8,
  };
}

test('P1-A.1 game-theory/cases/push SWR 直出且读写双端质量门禁拦截低质案例', async () => {
  const db = openDb();
  try {
    db.exec(`
      CREATE TABLE game_theory_cases (
        id TEXT PRIMARY KEY,
        env TEXT NOT NULL,
        title TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        background TEXT NOT NULL,
        incomplete_info TEXT NOT NULL,
        decision_point TEXT NOT NULL
      )
    `);
    const insert = db.prepare(`
      INSERT INTO game_theory_cases
        (id, env, title, dedupe_key, background, incomplete_info, decision_point)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    // 1 条低质案例 + 1 条合格案例
    insert.run('bad-short-case', 'corp_clash', '低质短案例', 'bad-short-case', '短背景', '短盲区', '短决策点');
    insert.run(
      'good-db-case',
      'corp_clash',
      '跨境合规审计闭门对决',
      'good-db-case',
      VALID_CASE_BG,
      '你不确定董事长是否已握有外部审计移交实锤，也不清楚CEO与投资人是否私下妥协。',
      '会议十分钟后开始。你选择当场亮明差异、要求会后单独核对，还是先暂缓签署纪要？',
    );

    let bgCalls = 0;
    const swrService = casePushService.createService({
      db,
      apiKey: 'test-key',
      baseUrl: 'http://dify.test/v1',
      swr: true,
      fetchImpl: async () => {
        bgCalls += 1;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref?.();
        });
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });

    const t0 = Date.now();
    const res = await swrService.getCasePush({ env: 'corp_clash', userId: 'u1' });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 200, `SWR should return under 200ms, got ${elapsed}ms`);
    assert.equal(res.id, 'good-db-case', 'must serve valid cached case and skip low-quality row');
    assert.equal(res.source, 'cache');
    assert.equal(res.quality, 'ok');
    assert.equal(res.warming, true, 'should trigger background warm when eligible pool < 5');
    assert.equal(bgCalls, 1);

    // 写入端门禁：同步模式返回低质案例（长度不足）不得写入 DB
    const writeGateService = casePushService.createService({
      db,
      apiKey: 'test-key',
      baseUrl: 'http://dify.test/v1',
      swr: false,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          data: {
            outputs: {
              case_json: JSON.stringify({
                id: 'bad-generated-case',
                env: 'corp_clash',
                title: '待拦截低质案例',
                dedupe_key: 'bad-generated-case',
                background: '高度重视统筹兼顾战略定力。'.repeat(25),
                incomplete_info: '信息盲区长度超过二十个字但正文明显是空洞套话。',
                decision_point: '今天会议上到底要不要表态支持还是继续观望呢？',
              }),
            },
          },
        }),
      }),
    });
    const gated = await writeGateService.getCasePush({ env: 'corp_clash', userId: 'u2' });
    assert.notEqual(gated.id, 'bad-generated-case');
    const badRow = db.prepare('SELECT id FROM game_theory_cases WHERE id = ?').get('bad-generated-case');
    assert.equal(badRow, undefined, 'low-quality generated case must not be persisted');
  } finally {
    db.close();
  }
});

test('P1-A.2 aesthetics/daily-push SWR 零阻塞直出并命中后台预热缓冲', async () => {
  const db = openDb();
  try {
    aestheticsPushService.initAestheticsPushTables(db);
    let calls = 0;
    let fetchFinished = false;
    const service = aestheticsPushService.createService({
      db,
      apiKey: 'test-key',
      baseUrl: 'http://dify.test/v1',
      swr: true,
      fetchImpl: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        const id = `ai-warmed-${calls}`;
        fetchFinished = true;
        return {
          ok: true,
          json: async () => ({
            data: {
              outputs: {
                scenario_json: JSON.stringify(makeValidScenario(id, `AI预热审美场景-${calls}`)),
              },
            },
          }),
        };
      },
    });

    const t1 = Date.now();
    const first = await service.getDailyPush({ userId: 'aes-user-1' });
    const elapsed1 = Date.now() - t1;
    assert.equal(fetchFinished, false, 'first SWR response must not wait for background Dify fetch');
    assert.ok(elapsed1 < 200, `first SWR response should be <200ms, got ${elapsed1}ms`);
    assert.equal(first.source, 'fallback');
    assert.equal(first.warming, true);

    await new Promise((resolve) => setTimeout(resolve, 350));

    const t2 = Date.now();
    const second = await service.getDailyPush({ userId: 'aes-user-1' });
    const elapsed2 = Date.now() - t2;
    assert.ok(elapsed2 < 80, `second SWR response should be <80ms, got ${elapsed2}ms`);
    assert.equal(second.source, 'dify', 'should immediately consume warmed AI scenario');
    assert.equal(second.dedupe_key, 'ai-warmed-1');
  } finally {
    db.close();
  }
});

test('P1-A.3 dict-query 缓存直出、共享 Cambridge 表、索引与回滚开关契约', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /idx_dict_query_log_lookup/);
  assert.match(serverSrc, /CREATE TABLE IF NOT EXISTS cambridge_entry_cache/);
  assert.match(serverSrc, /ENABLE_DICT_CACHE_FAST_RETURN/);
  assert.match(serverSrc, /DICT_CAMBRIDGE_COLD_BUDGET_MS/);
  assert.match(serverSrc, /dictFastReturnEnabled && hasCambridgeDisplayPayload\(basePayload\)/);
  assert.match(serverSrc, /getCachedCambridgeEntry\(/);
  assert.match(serverSrc, /setCachedCambridgeEntry\(/);

  const vocabInstantIdx = serverSrc.indexOf('fromVocabBook: true');
  const coldWaitIdx = serverSrc.indexOf('settleWithin(cambridgePromise, 8000)');
  assert.ok(vocabInstantIdx > 0 && coldWaitIdx > vocabInstantIdx, 'vocab-book fast path must precede 8s rollback wait');
});

test('P1-A.4 read/material-cache 异步入队回执、并发去重与租户隔离', async () => {
  const db = openDb();
  try {
    let calls = 0;
    const baseInput = {
      userId: 'user-a',
      theme: '跨境并购',
      packDate: '2026-12-31',
      sceneType: 'policy',
      sceneFramework: 'gov',
      taskQueue,
      generateFn: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 180));
        return VALID_MATERIAL;
      },
    };

    const t0 = Date.now();
    const first = readMaterialCacheService.getOrEnqueue(db, baseInput);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 100, `getOrEnqueue must return <100ms, got ${elapsed}ms`);
    assert.equal(first.status, 'generating');
    assert.equal(first.accepted, true);
    assert.ok(first.taskId);

    const dup = readMaterialCacheService.getOrEnqueue(db, baseInput);
    assert.equal(dup.status, 'generating');
    assert.equal(dup.taskId, first.taskId, 'concurrent enqueue must reuse same taskId');
    assert.equal(calls, 1);

    // 租户隔离：user-a 可见，user-b 不可见
    assert.ok(taskQueue.getPublicTask(first.taskId, 'user-a'), 'owner must see task');
    assert.equal(taskQueue.getPublicTask(first.taskId, 'user-b'), undefined, 'other tenant must not see task');

    await new Promise((resolve) => setTimeout(resolve, 350));

    const ready = readMaterialCacheService.get(db, baseInput);
    assert.equal(ready.status, 'ready');
    assert.ok(ready.body && ready.body.includes('甲方某企业'));
    assert.equal(taskQueue.getPublicTask(first.taskId, 'user-a').status, 'completed');
  } finally {
    db.close();
  }
});
