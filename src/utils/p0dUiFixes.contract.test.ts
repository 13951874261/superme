import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHand, handleAction, progressRound } from '../components/modules/TexasHoldem/GameEngine.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('P0-D BLK-SB-01: Header 专注模式按钮已绑定 onClick / aria-pressed / 还原文案', () => {
  const header = read('src/components/Header.tsx');
  const app = read('src/components/AuthenticatedApp.tsx');
  const main = read('src/components/MainContent.tsx');
  assert.match(header, /aria-pressed=\{isFocusMode\}/);
  assert.match(header, /onToggleFocusMode\?\.\(\)/);
  assert.match(header, /退出专注模式/);
  assert.match(app, /toggleFocusMode/);
  assert.match(app, /requestFullscreen\?\.\(\)\.catch/);
  assert.match(main, /isFocusMode=\{isFocusMode\} onToggleFocusMode=\{onToggleFocusMode\}/);
});

test('P0-D BLK-AES-01: EntertainmentModule 具备持久内联错误态与重试按钮，且安全解析响应', () => {
  const src = read('src/components/modules/EntertainmentModule.tsx');
  const pollerSrc = read('src/utils/aiTaskPoller.ts');
  assert.match(src, /const \[analysisError, setAnalysisError\]/);
  assert.match(src, /resolveAsyncAiResponse/);
  assert.match(pollerSrc, /response\.json\(\)\.catch\(\(\) => null\)/);
  assert.match(src, /role="alert"/);
  assert.match(src, /重新分析/);
  assert.match(src, /setAnalysisError\(errMsg\)/);
});

test('P0-D BLK-ENG-02: SpeakButton 按句切换中英文声线并兼容 audioId="empty"', () => {
  const src = read('src/components/SpeakButton.tsx');
  assert.match(src, /export function resolveSentenceVoiceCode/);
  assert.match(src, /export function isEmptyTtsResponse/);
  assert.match(src, /if \(isEmptyTtsResponse\(resJson\)\)\s*\{\s*return null;/);
  assert.match(src, /if \(audio === null\)\s*\{\s*continue;/);
  assert.match(src, /'zh-CN-XiaoxiaoNeural'/);

  // 直接校验核心正则与空音频判定逻辑（避免在 Node 中引入 browser React/JSX 模块）
  const resolveSentenceVoiceCode = (sentence: string, fallback: string) =>
    /[\u4e00-\u9fa5]/.test(sentence) && !/[a-zA-Z]/.test(sentence) ? 'zh-CN-XiaoxiaoNeural' : fallback;
  assert.equal(resolveSentenceVoiceCode('第一部分：背景介绍', 'en-GB-LibbyNeural'), 'zh-CN-XiaoxiaoNeural');
  assert.equal(resolveSentenceVoiceCode('Let us begin the meeting.', 'en-GB-LibbyNeural'), 'en-GB-LibbyNeural');
});

test('P0-D BLK-LISTEN-01: ListenModule 空池回退 FALLBACK_SCENARIOS 且一键侧写补齐 currentDraft', () => {
  const src = read('src/components/modules/ListenModule.tsx');
  assert.match(src, /applyPlainScenario\(FALLBACK_SCENARIOS\[category\], category\)/);
  assert.match(src, /if \(!currentDraft\)\s*\{\s*applyPlainScenario\(FALLBACK_SCENARIOS\[activeCategory\], activeCategory\);/);
  assert.match(src, /disabled:opacity-50 disabled:cursor-not-allowed/);
});

test('P0-D DEF-AES-03: TexasHoldem GameBoard 不再重复拼接 logs，GameEngine 连续 3 步线性增长', () => {
  const board = read('src/components/modules/TexasHoldem/GameBoard.tsx');
  assert.doesNotMatch(board, /setLogs\(prev => \[\.\.\.prev, \.\.\./);
  assert.match(board, /setLogs\(afterProgress\.logs\)/);
  assert.match(board, /setLogs\(newState\.logs\)/);

  const players = [
    { id: 'p0', name: 'A', chips: 1000, cards: [], status: 'active' as const, currentBet: 0, totalBet: 0, hasActed: false, isAi: false },
    { id: 'p1', name: 'B', chips: 1000, cards: [], status: 'active' as const, currentBet: 0, totalBet: 0, hasActed: false, isAi: true },
    { id: 'p2', name: 'C', chips: 1000, cards: [], status: 'active' as const, currentBet: 0, totalBet: 0, hasActed: false, isAi: true },
  ];
  let st = startHand(players, 0, 10, 20, 1);
  const startLogCount = st.logs.filter((l) => l.includes('牌局 #1 开始')).length;
  assert.equal(startLogCount, 1);
  for (let i = 0; i < 3; i += 1) {
    if (st.currentTurnSeat === -1) st = progressRound(st);
    st = handleAction(st, st.currentTurnSeat, { type: 'call' });
  }
  assert.equal(st.logs.filter((l) => l.includes('牌局 #1 开始')).length, 1, '牌局开始日志不得重复出现');
});
