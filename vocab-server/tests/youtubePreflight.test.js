/**
 * 运行：node vocab-server/tests/youtubePreflight.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  saveConfig,
  CONFIG_PATH,
  DEFAULT_COOKIES_FILE,
  getYoutubeProxy,
} = require('../services/youtubeRuntimeConfig');
const { checkCookies } = require('../services/youtubePreflight');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-preflight-'));
const origConfigPath = CONFIG_PATH;
const origSecrets = path.join(path.dirname(CONFIG_PATH), '../secrets');

// monkey patch paths via env for isolated test
process.env.YTDLP_PROXY = 'http://127.0.0.1:17897';

const sampleCookies = path.join(tmpDir, 'cookies.txt');
fs.writeFileSync(
  sampleCookies,
  '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tLOGIN_INFO\tdemo\n',
  'utf8',
);

const cookiesCheck = checkCookies(sampleCookies);
assert.equal(cookiesCheck.ok, true, 'LOGIN_INFO cookies should pass');
assert.equal(cookiesCheck.hasLoginInfo, true);

const missing = checkCookies(path.join(tmpDir, 'missing.txt'));
assert.equal(missing.ok, false);

const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
assert.match(serverSource, /youtube-preflight/, 'server must expose youtube preflight route');
assert.match(serverSource, /youtube-config/, 'server must expose youtube config route');

// 一键配置脚本必须复用已认证 SSH 通道，不得对受 requireAuth 保护的路由发起无认证 HTTP 请求
const oneClickPs1 = fs.readFileSync(
  path.join(__dirname, '../scripts/windows/setup-youtube-oneclick.ps1'),
  'utf8',
);
assert.doesNotMatch(oneClickPs1, /curl\.exe.*youtube-config/, 'one-click script must not POST youtube-config without auth');
assert.doesNotMatch(oneClickPs1, /Invoke-RestMethod.*youtube-preflight/, 'one-click script must not GET youtube-preflight without auth');
assert.match(oneClickPs1, /python3 -/, 'one-click script must upload config via SSH stdin python3');
assert.match(oneClickPs1, /youtube\.runtime\.json/, 'one-click script must write youtube.runtime.json');
assert.match(oneClickPs1, /youtube\.cookies\.txt/, 'one-click script must write youtube.cookies.txt');
assert.match(oneClickPs1, /runYoutubePreflight/, 'one-click script must invoke runYoutubePreflight via SSH');
assert.match(oneClickPs1, /function Quote-WinArg/, 'one-click script must define Quote-WinArg for PS5.1 Start-Process quoting');
assert.match(oneClickPs1, /Start-Process -FilePath \$PlinkPath -ArgumentList \$argLine/, 'Start-Process must receive pre-quoted single ArgumentList string');
assert.match(oneClickPs1, /'-batch'/, 'plink tunnel args must include -batch');

// systemd ProtectSystem=strict 需放行 config 与 secrets 写权限
const serviceSrc = fs.readFileSync(path.join(__dirname, '../../super-agent-vocab.service'), 'utf8');
assert.match(serviceSrc, /ReadWritePaths=.*\/var\/www\/super-agent\/vocab-server\/config/, 'service ReadWritePaths must include vocab-server/config');
assert.match(serviceSrc, /ReadWritePaths=.*\/var\/www\/super-agent\/vocab-server\/secrets/, 'service ReadWritePaths must include vocab-server/secrets');

console.log('youtubePreflight tests passed');
