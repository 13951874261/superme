const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');

test('Batch 4 UI & responsive contracts cover all 6 layout and sync fixes', () => {
  const rightPanel = fs.readFileSync(path.join(root, 'src/components/RightPanel.tsx'), 'utf8');
  assert.match(rightPanel, /hidden lg:block w-\[400px\]/);
  assert.match(rightPanel, /w-full max-w-\[400px\]/);
  assert.match(rightPanel, /双层结构/);
  assert.match(rightPanel, /border-t border-zinc-100 bg-zinc-50\/60/);

  const header = fs.readFileSync(path.join(root, 'src/components/Header.tsx'), 'utf8');
  assert.match(header, /<header className="@container/);
  assert.match(header, /@\[1060px\]:col-span-3/);
  assert.match(header, /@\[1060px\]:col-span-6/);
  assert.doesNotMatch(header, /relative h-7/);

  const speak = fs.readFileSync(path.join(root, 'src/components/modules/SpeakModule.tsx'), 'utf8');
  assert.match(speak, /flex flex-wrap border-b border-slate-100 pb-3 mb-6 gap-2/);

  const insight = fs.readFileSync(path.join(root, 'src/components/modules/insight/InsightScriptReadonlyView.tsx'), 'utf8');
  assert.match(insight, /import MarkdownRenderer from '\.\.\/\.\.\/MarkdownRenderer';/);
  assert.match(insight, /<MarkdownRenderer/);

  const main = fs.readFileSync(path.join(root, 'src/components/MainContent.tsx'), 'utf8');
  assert.match(main, /pb-24/);

  const write = fs.readFileSync(path.join(root, 'src/components/modules/english/tabs/WriteTab.tsx'), 'utf8');
  assert.match(write, /mt-4 pb-8 shrink-0 flex flex-col gap-2/);

  const freeOral = fs.readFileSync(path.join(root, 'src/components/modules/freeOral/FreeOralConversation.tsx'), 'utf8');
  assert.match(freeOral, /syncSummary\(result\.session, nextMessages\.length\)/);

  const freeOralSvc = fs.readFileSync(path.join(root, 'vocab-server/services/freeOralSessions.js'), 'utf8');
  assert.match(freeOralSvc, /session\.messageCount = Number\(countRow\?\.message_count \|\| 0\)/);
  assert.match(freeOralSvc, /session\.messageCount = session\.messages\.length/);
});
