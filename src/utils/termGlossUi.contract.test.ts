import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');

test('GlobalTaskCenter 透传材料与今日长文 meanings 缓存且已在 accountStorage 注册', () => {
  const src = fs.readFileSync(path.join(root, 'src/components/GlobalTaskCenter.tsx'), 'utf8');
  assert.match(src, /super_agent_last_generated_meanings/);
  assert.match(src, /super_agent_material_meanings/);
  const storageSrc = fs.readFileSync(path.join(root, 'src/utils/accountStorage.ts'), 'utf8');
  assert.match(storageSrc, /'super_agent_last_generated_meanings'/);
  assert.match(storageSrc, /'super_agent_material_meanings'/);
});

test('vocabAPI 导出 batchGlossTerms 走 /batch-gloss 批量轻接口', () => {
  const src = fs.readFileSync(path.join(root, 'src/services/vocabAPI.ts'), 'utf8');
  assert.match(src, /export async function batchGlossTerms\(/);
  assert.match(src, /request<[\s\S]{0,120}>\('\/batch-gloss'/);
});

test('DashboardTab 按当前 briefingTab 优先批译且不被 vocabDetailsMap 变更中断', () => {
  const src = fs.readFileSync(path.join(root, 'src/components/modules/english/tabs/DashboardTab.tsx'), 'utf8');
  assert.match(src, /batchGlossTerms\(chunk,\s*\{\s*contextHint:\s*theme\s*\}\)/);
  assert.match(src, /const isMaterial = briefingTab === 'material'/);
  assert.match(src, /handleRetryMeaning/);
  assert.doesNotMatch(src, /requestIdleCallback\(kickOff/, '不应再盲等 1.8s 才启动当前页批译');

  const effectStart = src.indexOf('// 1. 当前页签优先批量补译 useEffect');
  assert.ok(effectStart >= 0, '必须存在新的批量补译 useEffect');
  const depsStart = src.indexOf('}, [', effectStart);
  const depsEnd = src.indexOf(']);', depsStart);
  const depsBlock = src.slice(depsStart, depsEnd);
  assert.ok(!depsBlock.includes('vocabDetailsMap'), 'vocabDetailsMap 不应作为补译 effect 依赖，避免收录词时取消进行中批译');
  assert.ok(depsBlock.includes('briefingTab'), '应依赖 briefingTab 切换优先补译当前页签');
});

test('VocabularyGrid 支持 seedMeanings 与显式三态（加载中 / 失败可重试）', () => {
  const src = fs.readFileSync(path.join(root, 'src/components/modules/english/tabs/dashboard/VocabularyGrid.tsx'), 'utf8');
  assert.match(src, /seedMeanings\?:/);
  assert.match(src, /loadingGlossKeys\?:/);
  assert.match(src, /failedGlossKeys\?:/);
  assert.match(src, /onRetryMeaning\?:/);
  assert.match(src, /暂无释义 · 点击重试/);
  assert.match(src, /resolveMeaningState\(/);
});
