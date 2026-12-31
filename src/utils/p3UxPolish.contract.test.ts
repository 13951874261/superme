import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

test('P3-1: GlobalTaskCenter 具备 Escape 关闭、关闭态不可见隔离与完整 aria 标签', () => {
  const src = read('src/components/GlobalTaskCenter.tsx');
  assert.match(src, /event\.key === 'Escape'/);
  assert.match(src, /role="dialog"/);
  assert.match(src, /aria-modal="true"/);
  assert.match(src, /aria-hidden=\{!isOpen\}/);
  assert.match(src, /translate-x-full invisible pointer-events-none/);
  assert.match(src, /aria-label="关闭后台任务中心"/);
  assert.match(src, /type="button"\s+onClick=\{\(\) => setIsOpen\(false\)\}/);
});

test('P3-2: Sidebar Career Progression 取消同步退出且 soundEffects 异常不向外抛错', async () => {
  const sidebar = read('src/components/Sidebar.tsx');
  assert.doesNotMatch(sidebar, /AnimatePresence/);
  assert.match(sidebar, /setCareerEditData\(\{ \.\.\.careerPath \}\);\s*setIsEditingCareer\(false\);/);

  // 运行时故障注入：模拟浏览器阻止 AudioContext 创建或抛出 NotAllowedError
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const ThrowingAudioCtx = function () {
    throw new Error('Autoplay blocked');
  };
  (globalThis as { window?: unknown }).window = {
    AudioContext: ThrowingAudioCtx,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  try {
    const sfx = await import('./soundEffects.ts');
    assert.doesNotThrow(() => sfx.playClick());
    assert.doesNotThrow(() => sfx.playPageTurn());
    assert.doesNotThrow(() => sfx.playSuccess());
    assert.doesNotThrow(() => sfx.playError());
    assert.doesNotThrow(() => sfx.playReveal());
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
  }
});

test('P3-3: DictionaryPanel 无十六进制扰码且 VocabExportControl 小列表直出下载无 onExported(0)', () => {
  const dict = read('src/components/DictionaryPanel.tsx');
  assert.doesNotMatch(dict, /ScrambleTextPlugin/);
  assert.doesNotMatch(dict, /scrambleText/);
  assert.doesNotMatch(dict, /ABCDEFabcdef0123456789/);
  assert.match(dict, /DICT_LOADING_PHASES/);
  assert.match(dict, /role="status"/);

  const exportCtrl = read('src/components/VocabExportControl.tsx');
  assert.match(exportCtrl, /DIRECT_EXPORT_THRESHOLD = 200/);
  assert.match(exportCtrl, /downloadCsvText\(buildVocabCsv\(normalized\)/);
  assert.doesNotMatch(exportCtrl, /onExported\?\.\(0,/);
  assert.match(exportCtrl, /onQueued\?\.\(scope\)/);
  assert.match(exportCtrl, /当前范围内暂无可导出词条/);

  const vocabBook = read('src/components/VocabularyBook.tsx');
  assert.match(vocabBook, /totalCount=\{stats\.total\}/);
  assert.match(vocabBook, /onQueued=\{\(\) =>/);
});

test('P3-4: EntertainmentModule 交互复盘移除静态伪装文案并明确标注本地备忘', () => {
  const src = read('src/components/modules/EntertainmentModule.tsx');
  assert.doesNotMatch(src, /今日在线上对【政商务饭局与敬酒】及【古典音乐鉴赏】情境进行了分析/);
  assert.doesNotMatch(src, /明日重点训练【中式雅集】的香道微力量控制/);
  assert.match(src, /本地结构化备忘（非 AI 评估）/);
  assert.match(src, /learnSet\('aesthetics_reflection_memo'/);
});

test('P3-7: src 目录下零 framer-motion 引用，已统一收敛到 motion/react', () => {
  const files = walkFiles(path.join(root, 'src'));
  const hits: string[] = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    if (/from\s+['"]framer-motion['"]|require\(['"]framer-motion['"]\)/.test(content)) {
      hits.push(path.relative(root, file));
    }
  }
  assert.deepEqual(hits, [], `以下文件仍引用 framer-motion: ${hits.join(', ')}`);
});

test('Bug1: GlobalTaskCenter 查看材料按任务类型分流 Tab 且下载兼容 article/transcript', () => {
  const gtc = read('src/components/GlobalTaskCenter.tsx');
  assert.match(gtc, /const handleViewMaterial = \(task: TaskItem\)/);
  assert.match(gtc, /const targetTab: 'longform' \| 'material' = isMaterialTask \? 'material' : 'longform'/);
  assert.match(gtc, /super_agent_open_briefing_tab/);
  assert.match(gtc, /new CustomEvent\('open-uploaded-material', \{ detail: \{ tab: targetTab \} \}\)/);
  assert.match(gtc, /task\.result\.content \|\| task\.result\.article \|\| task\.result\.transcript/);

  const dash = read('src/components/modules/english/tabs/DashboardTab.tsx');
  assert.match(dash, /detail\?\.tab/);
  assert.match(dash, /sessionStorage\.getItem\('super_agent_open_briefing_tab'\)/);
  assert.match(dash, /setBriefingTab\('longform'\)/);
});
