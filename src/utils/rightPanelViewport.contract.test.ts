import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('RightPanel 支持三档宽度切换、左边缘拖拽与新窗口打开且不卸载 iframe', () => {
  const src = read('src/components/RightPanel.tsx');
  assert.match(src, /type PanelWidthMode = 'standard' \| 'wide' \| 'full' \| 'custom'/);
  assert.match(src, /data-testid="right-panel-width-toggle"/);
  assert.match(src, /data-testid="right-panel-open-external"/);
  assert.match(src, /data-testid="right-panel-resize-handle"/);
  assert.match(src, /cursor-col-resize/);
  assert.match(src, /isResizing && \(\s*<div className="absolute inset-0 z-30 cursor-col-resize/);
  assert.match(src, /w-\[min\(68vw,1080px\)\]/);
  assert.match(src, /w-\[92vw\]/);
  // 既有契约保留：占位 400px + 标准态 max-w-[400px] + 常驻 iframe
  assert.match(src, /hidden lg:block w-\[400px\]/);
  assert.match(src, /w-full max-w-\[400px\]/);
  assert.match(src, /\{hasOpenedAssistant && <DifyAssistantFrame refreshKey=\{profile\} \/>\}/);
});

test('DifyAssistantFrame 广播当前 iframe URL 且不改 props 签名', () => {
  const src = read('src/components/DifyAssistantFrame.tsx');
  assert.match(src, /dify-assistant-url-ready/);
  assert.match(src, /credentialless/);
  assert.match(src, /loading="eager"/);
});

test('ChatModule 呼出独立对话大屏默认附带 preferWide 且不强制新建', () => {
  const src = read('src/components/ChatModule.tsx');
  assert.match(src, /preferWide:\s*true/);
  assert.doesNotMatch(src, /forceNew:\s*true/);
});
