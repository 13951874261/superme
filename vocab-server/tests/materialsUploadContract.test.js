/**
 * 材料上传契约：upload.single 必须读取 req.file，且分片落盘需兼容跨分区
 * 运行：node vocab-server/tests/materialsUploadContract.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

function routeSegment(routePath) {
  const start = source.indexOf(`app.post('${routePath}'`);
  assert.ok(start >= 0, `${routePath} 路由必须存在`);
  const end = source.indexOf("\napp.", start + 1);
  return source.slice(start, end > start ? end : undefined);
}

// upload.single('xxx') 的文件在 req.file，单独读 req.files[0] 会恒为 undefined 并误报 400
for (const routePath of [
  '/api/materials/upload-chunk',
  '/api/materials/upload-direct',
  '/api/materials/fetch-video',
]) {
  const segment = routeSegment(routePath);
  assert.match(segment, /upload\.single\(/, `${routePath} 应使用 upload.single`);
  assert.match(segment, /req\.file \|\| req\.files\?\.\[0\]/, `${routePath} 必须优先读取 req.file`);
}

// 分片落盘跨挂载点兜底
const chunkSegment = routeSegment('/api/materials/upload-chunk');
assert.match(chunkSegment, /EXDEV/, 'upload-chunk 必须处理 EXDEV 跨分区错误');
assert.match(chunkSegment, /copyFileSync/, 'upload-chunk 必须在 rename 失败时回退 copyFileSync');

// 材料提纯必须使用 english_mastery_logic 对应的密钥解析器，严禁误用 DIFY_VIDEO_WORKFLOW_KEY 或失效硬编码 Key
const materialProcessStart = source.indexOf("app.post('/api/material/process-and-extract'");
assert.ok(materialProcessStart >= 0, '材料提纯路由必须存在');
const materialProcessEnd = source.indexOf('\napp.', materialProcessStart + 1);
const materialProcessSegment = source.slice(
  materialProcessStart,
  materialProcessEnd > materialProcessStart ? materialProcessEnd : undefined
);
assert.match(
  materialProcessSegment,
  /resolveMaterialExtractWorkflowKey\(process\.env\)/,
  '材料提纯必须通过 resolveMaterialExtractWorkflowKey 解析工作流密钥'
);
assert.doesNotMatch(
  materialProcessSegment,
  /DIFY_VIDEO_WORKFLOW_KEY/,
  '材料提纯禁止误用 DIFY_VIDEO_WORKFLOW_KEY（音视频转字幕工作流）'
);
assert.doesNotMatch(
  materialProcessSegment,
  /app-cArGQg7bAnePU0ts63FoHrAG/,
  '材料提纯禁止硬编码已失效兜底 Key'
);

// english_mastery_logic 输入字段为 material_text（max_length=150000）
assert.match(
  materialProcessSegment,
  /material_text:\s*String\(articleText\s*\|\|\s*''\)\.slice\(0,\s*140000\)/,
  '材料提纯 workflows/run 必须传入 material_text 并做长度保护'
);
assert.match(
  materialProcessSegment,
  /runDifyWorkflowCollectOutputs\(/,
  '材料提纯必须通过 runDifyWorkflowCollectOutputs 流式调用 Dify 工作流'
);

console.log('materialsUploadContract tests passed');
