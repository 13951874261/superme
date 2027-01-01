const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { requireAuth } = require('../services/authService');

test('requireAuth safely rejects malformed percent-encoded cookies with 401 instead of throwing URIError', () => {
  const middleware = requireAuth({ authenticate: () => null });
  let statusCode = 0;
  let body = null;
  let nextCalled = false;
  const req = { headers: { cookie: 'super_agent_session=%E0%A4%A' } };
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; },
  };
  assert.doesNotThrow(() => middleware(req, res, () => { nextCalled = true; }));
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 401);
  assert.deepEqual(body, { authenticated: false });
});

test('server.js enforces trust proxy, disables x-powered-by, restricts CORS, removes defective micro-cache, and orders books gate after auth', () => {
  const root = path.join(__dirname, '..', '..');
  const serverSrc = fs.readFileSync(path.join(root, 'vocab-server/server.js'), 'utf8');
  assert.match(serverSrc, /app\.set\('trust proxy', 1\)/);
  assert.match(serverSrc, /app\.disable\('x-powered-by'\)/);
  assert.match(serverSrc, /defaultAllowedOrigins/);
  assert.doesNotMatch(serverSrc, /app\.use\(cors\(\)\)/);
  assert.doesNotMatch(serverSrc, /_routeMicroCache/);
  assert.doesNotMatch(serverSrc, /invalidateRouteCache/);

  const globalGate = serverSrc.indexOf("app.use('/api', requireAuth(authService), bindAuthenticatedUser)");
  const booksGate = serverSrc.indexOf("app.use('/api/books',");
  assert.ok(globalGate > 0 && booksGate > globalGate, '/api/books gate must be mounted after global requireAuth');
});

test('frontend Batch 3 contracts: sync submit locks, no hardcoded lzhmy default, no blocking Google Fonts, interceptor lock wiring', () => {
  const root = path.join(__dirname, '..', '..');

  const loginSrc = fs.readFileSync(path.join(root, 'src/components/LoginPage.tsx'), 'utf8');
  assert.match(loginSrc, /const submitLockRef = useRef\(false\);/);
  assert.match(loginSrc, /if \(isSubmitting \|\| submitLockRef\.current\) return;/);

  const dashSrc = fs.readFileSync(path.join(root, 'src/components/modules/english/tabs/DashboardTab.tsx'), 'utf8');
  assert.match(dashSrc, /const autoGenerateLockRef = useRef\(false\);/);
  assert.match(dashSrc, /let settled = false;/);

  const profileSrc = fs.readFileSync(path.join(root, 'src/utils/profileHelper.ts'), 'utf8');
  assert.match(profileSrc, /export function readStoredAppUserId\(\): string/);
  assert.doesNotMatch(profileSrc, /const defaultId = 'lzhmy';/);

  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /readStoredAppUserId\(\)/);
  assert.match(appSrc, /const isLocked = isInterceptorEnabled && \(!!pendingSentenceDebt \|\| shouldForceModal\);/);
  assert.match(appSrc, /正在验证会话…/);

  const cssSrc = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');
  assert.doesNotMatch(cssSrc, /fonts\.googleapis\.com/);
});
