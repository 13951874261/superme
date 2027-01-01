import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('P1-B.1 AuthenticatedApp 首屏不再双预加载 Dify iframe 与 embed.min.js', () => {
  const src = read('src/components/AuthenticatedApp.tsx');
  assert.doesNotMatch(src, /prepareDifyAssistantIframe/, 'AuthenticatedApp 不得在首屏预拉取 embed-session');
  assert.doesNotMatch(src, /requestIdleCallback\s*\(\s*runEmbed/, 'AuthenticatedApp 不得首屏空闲自动注入 embed.min.js');
  assert.match(src, /chatbotOpenTimerRef/, '首次点击答疑时应轮询就绪自动打开避免点两下');
});

test('P1-B.2 RightPanel 首次打开助手 Tab 后再挂载 DifyAssistantFrame 且常驻', () => {
  const src = read('src/components/RightPanel.tsx');
  assert.match(src, /const \[hasOpenedAssistant, setHasOpenedAssistant\] = useState\(false\)/);
  assert.match(src, /if \(isOpen && activeTab === 'assistant'\)\s*\{\s*setHasOpenedAssistant\(true\);\s*\}/);
  assert.match(src, /\{hasOpenedAssistant && <DifyAssistantFrame refreshKey=\{profile\} \/>\}/);
  assert.doesNotMatch(src, /\{isOpen && \([\s\S]*DifyAssistantFrame/, '关闭面板不得卸载已打开的 iframe');
});

test('P1-B.3 ListenModule 懒加载 InsightMindMap/BookTheoryPanel 并按需导入 docx', () => {
  const src = read('src/components/modules/ListenModule.tsx');
  assert.doesNotMatch(src, /^import\s+InsightMindMap\s+from/m, 'InsightMindMap 不得静态导入');
  assert.doesNotMatch(src, /^import\s+BookTheoryPanel\s+from/m, 'BookTheoryPanel 不得静态导入');
  assert.doesNotMatch(src, /^import\s+\{\s*downloadInsightDocx\s*\}\s+from/m, 'insightWordExport 不得静态导入');
  assert.match(src, /const InsightMindMap = lazy\(\(\) => import\('\.\/insight\/InsightMindMap'\)\)/);
  assert.match(src, /const BookTheoryPanel = lazy\(\(\) => import\('\.\.\/books\/BookTheoryPanel'\)\)/);
  const dynamicDocxImports = src.match(/await import\('\.\.\/\.\.\/utils\/insightWordExport'\)/g) || [];
  assert.equal(dynamicDocxImports.length, 2, '两处 Word 导出均须按需动态导入 insightWordExport');
  assert.match(src, /<Suspense[\s\S]*<BookTheoryPanel \/>/);
});

test('P1-B.4 DashboardTab 使用批量 includePayload 消除 N+1 getVocabItem 且 vocabAPI 去重', () => {
  const dash = read('src/components/modules/english/tabs/DashboardTab.tsx');
  const api = read('src/services/vocabAPI.ts');
  assert.match(dash, /lookupVocabWords\(batch,\s*\{\s*includePayload:\s*true\s*\}\)/);
  assert.match(dash, /if \(item\._light !== true && item\.payload !== undefined\) return item;/);
  assert.match(api, /vocabRequestDeduper\.run\(dedupeKey/);
  assert.match(api, /includePayload \? \{ includePayload: true \} : \{\}/);
});

test('P1-C.1 /api/vocab/lookup SQL 命中 idx_vocab_user_word 复合索引', () => {
  const server = read('vocab-server/server.js');
  assert.match(
    server,
    /WHERE user_id = \? AND word COLLATE NOCASE IN \(\$\{placeholders\}\)/,
    'vocab/lookup 必须将 COLLATE NOCASE 放在 word 列上以命中复合索引',
  );
  assert.match(server, /const includePayload = req\.body\?\.includePayload === true;/);

  let db: any;
  try {
    const Database = require('better-sqlite3');
    db = new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(':memory:');
  }
  try {
    db.exec(`
      CREATE TABLE vocabulary (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        word TEXT,
        added_at INTEGER
      );
      CREATE INDEX idx_vocab_user_id ON vocabulary(user_id);
      CREATE INDEX idx_vocab_user_word ON vocabulary(user_id, word COLLATE NOCASE);
    `);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id, word FROM vocabulary WHERE user_id = ? AND word COLLATE NOCASE IN (?, ?) ORDER BY added_at DESC')
      .all('u1', 'alpha', 'beta');
    const detail = plan.map((r: any) => String(r.detail || '')).join(' | ');
    assert.match(detail, /idx_vocab_user_word/, `应命中 idx_vocab_user_word，实际计划: ${detail}`);
  } finally {
    db.close();
  }
});
