/**
 * Google/GitHub sign-in mints the connector's own key (2026-11-30).
 *
 * next's per-key lock on past-session search sees API keys; a JWT passes as
 * "the phone app". Email sign-in always minted the connector its own
 * sk-purmemo-… key, but Google/GitHub sign-in stored live's JWT (plus a
 * refresh token), so those connectors looked like the phone app. Now the social
 * callback uses the JWT once, to mint a key through the same helper as the email
 * flow; if that fails, sign-in fails plainly and the JWT is never stored.
 * The key is named after the client (redirect_uri host) and minted before the
 * client's previous key is revoked. Connectors signed in the old way (JWT plus
 * refresh token) work until the JWT expires, then must sign in again: they are
 * never refreshed, minted for or revoked.
 *
 * Boots the real Express app from dist with live mocked (no network). The
 * refresh-token store is turned on with throwaway secrets so the legacy path
 * can be exercised through its real durable lookup.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { createHash, createCipheriv, randomBytes } from 'node:crypto';

const LIVE = 'https://api.invalid';
const ENC_KEY = randomBytes(32);
process.env.MCP_INTERNAL_SECRET = 'test-internal-secret';
process.env.MCP_REFRESH_TOKEN_ENCRYPTION_KEY = ENC_KEY.toString('hex');
process.env.API_URL = LIVE; // refresh-token-store reads API_URL at import

const SOCIAL_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzb2NpYWwifQ.c2lnbmF0dXJl';
const FRESH_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmcmVzaCJ9.c2lnbmF0dXJl';
const LEGACY_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsZWdhY3kifQ.c2lnbmF0dXJl';
const EMAIL_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlbWFpbCJ9.c2lnbmF0dXJl';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const seal = (plain) => {
  const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `${iv.toString('hex')}:${enc.toString('hex')}:${c.getAuthTag().toString('hex')}`;
};

let base, srv, calls, mintMode, valid, expired, persisted, mintCount, executeOk, keys;
const realFetch = globalThis.fetch;
const local = (path, init) => realFetch(base + path, { redirect: 'manual', ...init });
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

before(async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(base)) return realFetch(url, init);
    const h = init.headers || {};
    const bearer = (h.Authorization || h.authorization || '').replace('Bearer ', '');
    const method = init.method || 'GET';
    calls.push({ u, method, bearer, body: init.body });
    if (u === `${LIVE}/api/v1/auth/me`) return valid.has(bearer) ? res(200, { user_id: 'acct-1', email: 'a@example.com' }) : res(401, {});
    if (u === `${LIVE}/api/v1/auth/login`) return res(200, { access_token: EMAIL_JWT });
    if (u === `${LIVE}/api/v1/api-keys/` && method === 'GET') return res(200, { api_keys: keys.filter((k) => k.is_active).slice().reverse() }); // newest first, like live
    if (u === `${LIVE}/api/v1/api-keys/` && method === 'POST') {
      if (mintMode === 'fail') return res(500, { detail: 'boom' });
      if (mintMode === 'throw') throw new TypeError('fetch failed');
      const key = `sk-purmemo-minted-${++mintCount}`;
      const row = { id: `id-${mintCount}`, name: JSON.parse(init.body).name, is_active: true };
      keys.push(row); valid.add(key);
      return res(201, { api_key: row, full_key: key });
    }
    if (u.startsWith(`${LIVE}/api/v1/api-keys/`) && method === 'DELETE') {
      const row = keys.find((k) => k.id === u.split('/').pop());
      if (!row) return res(404, {});
      row.is_active = false; return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    }
    if (u === `${LIVE}/api/v1/auth/refresh`) {
      const rt = JSON.parse(init.body).refresh_token;
      if (rt !== 'rt-legacy') return res(401, {});
      valid.add(FRESH_JWT);
      return res(200, { access_token: FRESH_JWT, refresh_token: 'rt-rotated' });
    }
    if (u.startsWith(`${LIVE}/api/v1/internal/mcp-refresh-tokens/`)) {
      const hash = u.split('/').pop();
      if (method === 'GET') return persisted[hash] ? res(200, { ciphertext: persisted[hash] }) : res(404, {});
      if (method === 'PUT') { persisted[hash] = JSON.parse(init.body).ciphertext; return res(200, {}); }
      if (method === 'DELETE') { delete persisted[hash]; return res(200, {}); }
    }
    if (u === `${LIVE}/api/v10/mcp/tools/execute`) {
      if (expired.has(bearer) || !executeOk(bearer)) return res(401, {});
      return res(200, { content: [{ type: 'text', text: `served for ${bearer}` }] });
    }
    return res(503, {});
  };
  const { startRemoteServer } = await import('../dist/remote/start.js');
  const { app } = await startRemoteServer({
    API_URL: LIVE, CLIENT_VERSION: '0.0.0-test', PLATFORM: 'test',
    TOOLS: [{ name: 'recall_memories', description: 'recall', inputSchema: { type: 'object' } }],
    RESOURCES: [], RESOURCE_TEMPLATES: [], PROMPTS: [], server: null,
    getResolvedApiKey: () => null, setResolvedApiKey: () => {}, resolveApiKey: async () => null, checkForUpdates: () => {},
    listen: false,
    readDeps: { env: {}, killFileExists: () => false }, // no next: every read goes to live
  });
  await new Promise((resolve) => { srv = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { globalThis.fetch = realFetch; srv?.close(); });
beforeEach(() => {
  calls = []; mintMode = 'ok'; valid = new Set([SOCIAL_JWT]); expired = new Set(); persisted = {}; mintCount = 0; keys = [];
  executeOk = () => true;
});

const VERIFIER = 'v'.repeat(48);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const paramsFor = (redirect_uri) => Buffer.from(JSON.stringify({ client_id: 'claude-x', redirect_uri, code_challenge: CHALLENGE, code_challenge_method: 'S256' })).toString('base64');
const PARAMS = paramsFor('https://claude.ai/cb');
const mints = () => calls.filter((c) => c.u === `${LIVE}/api/v1/api-keys/` && c.method === 'POST');
const refreshes = () => calls.filter((c) => c.u === `${LIVE}/api/v1/auth/refresh`);
const revokes = () => calls.filter((c) => c.method === 'DELETE' && c.u.includes('/api/v1/api-keys/'));
const NAME = /^claude\.ai \(\d{4}-\d{2}-\d{2}\)$/;

async function socialSignIn(provider = 'google', extra = { refresh_token: 'rt-social' }, params = PARAMS) {
  const login = await local(`/oauth/${provider}/login?params=${encodeURIComponent(params)}`);
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  return local('/oauth/callback?' + new URLSearchParams({ token: SOCIAL_JWT, state, ...extra }));
}
async function tokenFor(callbackHtml) {
  const code = callbackHtml.match(/code=(code_[A-Za-z0-9_-]+)/)?.[1];
  assert.ok(code, 'the success page carries an authorization code');
  const r = await local('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: 'https://claude.ai/cb', code_verifier: VERIFIER, client_id: 'claude-x' }) });
  assert.equal(r.status, 200);
  return (await r.json()).access_token;
}
const rpc = (bearer, method, params, sessionId) => local('/mcp/messages', { method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
const toolText = async (r) => { const t = await r.text(); const j = JSON.parse(t.includes('data: ') ? t.split('data: ')[1] : t); return j.result?.content?.[0]?.text ?? j.error?.message ?? j.content?.[0]?.text; };

describe('Google/GitHub sign-in mints the connector its own key', () => {
  for (const provider of ['google', 'github']) {
    it(`${provider}: the token the connector issues and uses is a minted sk-purmemo key, never the JWT`, async () => {
      const r = await socialSignIn(provider);
      assert.equal(r.status, 200);
      const accessToken = await tokenFor(await r.text());
      assert.equal(accessToken, 'sk-purmemo-minted-1');
      assert.notEqual(accessToken, SOCIAL_JWT);
      // The key is what the connector then sends to live.
      calls = [];
      const init = await rpc(accessToken, 'initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.status, 200);
      const sid = init.headers.get('mcp-session-id');
      assert.equal(await toolText(await rpc(accessToken, 'tools/call', { name: 'recall_memories', arguments: { query: 'q' } }, sid)), 'served for sk-purmemo-minted-1');
      assert.ok(calls.every((c) => c.bearer !== SOCIAL_JWT), 'the JWT is never sent to live after sign-in');
    });
  }

  it('the mint uses the JWT once, through the same endpoint and key name as the email flow', async () => {
    const r = await socialSignIn();
    assert.equal(r.status, 200);
    const social = mints();
    assert.equal(social.length, 1, 'exactly one mint');
    assert.equal(social[0].bearer, SOCIAL_JWT, 'minted with the JWT the provider handed back');
    assert.match(JSON.parse(social[0].body).name, NAME);
    const jwtUses = calls.filter((c) => c.bearer === SOCIAL_JWT).map((c) => `${c.method} ${c.u.replace(LIVE, '')}`);
    assert.deepEqual(jwtUses, ['GET /api/v1/auth/me', 'POST /api/v1/api-keys/', 'GET /api/v1/api-keys/'], 'validate, then the email flow\'s mint (mint first, then look for a previous key), nothing else');

    calls = [];
    const email = await local('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@example.com', password: 'pw', params: PARAMS }).toString() });
    assert.equal(email.status, 302);
    const emailMint = mints();
    assert.equal(emailMint.length, 1);
    assert.equal(emailMint[0].u, social[0].u);
    assert.equal(JSON.parse(emailMint[0].body).name, JSON.parse(social[0].body).name);
  });

  for (const mode of ['fail', 'throw']) {
    it(`minting ${mode === 'fail' ? 'refused by live' : 'unreachable'}: sign-in fails plainly, no code, the JWT is never stored`, async () => {
      mintMode = mode;
      keys.push({ id: 'id-old', name: 'claude.ai (2026-11-01)', is_active: true });
      const r = await socialSignIn();
      assert.equal(r.status, 502);
      assert.match(r.headers.get('content-type'), /^text\/plain/);
      const text = await r.text();
      assert.match(text, /sign in again/i);
      assert.ok(!text.includes('code='), 'no authorization code is issued');
      assert.deepEqual(persisted, {}, 'no refresh token persisted for the JWT');
      assert.equal(revokes().length, 0, 'mint first: a failed mint revokes nothing');
      assert.equal(keys.find((k) => k.id === 'id-old').is_active, true, 'the previous key still works');
      // Nothing about the JWT was kept: once it expires, it cannot be refreshed into a session.
      valid.delete(SOCIAL_JWT); calls = [];
      const init = await rpc(SOCIAL_JWT, 'initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.status, 401);
      assert.equal(refreshes().length, 0);
    });
  }

  it('a minted-key connector does not depend on the JWT or its refresh token afterwards', async () => {
    const accessToken = await tokenFor(await (await socialSignIn()).text());
    assert.deepEqual(persisted, {}, 'the provider\'s refresh token is not stored');
    valid.delete(SOCIAL_JWT); // the JWT expires (4 h)
    calls = [];
    const init = await rpc(accessToken, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.status, 200);
    assert.equal(await toolText(await rpc(accessToken, 'tools/call', { name: 'recall_memories', arguments: { query: 'q' } }, init.headers.get('mcp-session-id'))), 'served for sk-purmemo-minted-1');
    assert.equal(refreshes().length, 0, 'no refresh is ever needed');
    // And the expired JWT itself cannot be refreshed back into a session.
    calls = [];
    assert.equal((await rpc(SOCIAL_JWT, 'initialize', { protocolVersion: '2025-03-26' })).status, 401);
    assert.equal(refreshes().length, 0);
  });
});

describe('email sign-in is unchanged', () => {
  it('mints with the login JWT and hands the key to /oauth/authorize', async () => {
    const r = await local('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@example.com', password: 'pw', params: PARAMS }).toString() });
    assert.equal(r.status, 302);
    const loc = new URL(r.headers.get('location'), 'http://x');
    assert.equal(loc.pathname, '/oauth/authorize');
    assert.equal(Buffer.from(loc.searchParams.get('session'), 'base64').toString(), 'sk-purmemo-minted-1');
    assert.equal(mints().length, 1);
    assert.equal(mints()[0].bearer, EMAIL_JWT);
    assert.match(JSON.parse(mints()[0].body).name, NAME);
  });
  it('a failed mint still answers 500 "Failed to provision API key"', async () => {
    mintMode = 'fail';
    const r = await local('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@example.com', password: 'pw', params: PARAMS }).toString() });
    assert.equal(r.status, 500);
    assert.equal(await r.text(), 'Failed to provision API key');
  });
});

describe('keys are per client: mint first, then revoke only the same client\'s previous key', () => {
  it('another client\'s key survives a sign-in; the same client\'s previous key is revoked after the mint', async () => {
    keys.push({ id: 'id-chatgpt', name: 'chatgpt.com (2026-11-01)', is_active: true }, { id: 'id-old-claude', name: 'claude.ai (2026-11-01)', is_active: true });
    const r = await socialSignIn();
    assert.equal(r.status, 200);
    assert.match(JSON.parse(mints()[0].body).name, NAME);
    assert.deepEqual(revokes().map((c) => c.u.split('/').pop()), ['id-old-claude']);
    assert.ok(calls.indexOf(mints()[0]) < calls.indexOf(revokes()[0]), 'revoked only after the mint succeeded');
    assert.equal(keys.find((k) => k.id === 'id-chatgpt').is_active, true);
    assert.equal(keys.find((k) => k.id === 'id-1').is_active, true, 'the new key is never revoked');
  });
  it('a ChatGPT sign-in is named after chatgpt.com and leaves claude.ai\'s key alone', async () => {
    keys.push({ id: 'id-claude', name: 'claude.ai (2026-11-01)', is_active: true });
    const r = await socialSignIn('google', {}, paramsFor('https://chatgpt.com/connector_platform_oauth_redirect'));
    assert.equal(r.status, 200);
    assert.match(JSON.parse(mints()[0].body).name, /^chatgpt\.com \(\d{4}-\d{2}-\d{2}\)$/);
    assert.equal(revokes().length, 0);
    assert.equal(keys.find((k) => k.id === 'id-claude').is_active, true);
  });
  it('email sign-in follows the same rule: named after the client, previous key revoked after the mint', async () => {
    keys.push({ id: 'id-chatgpt', name: 'chatgpt.com (2026-11-01)', is_active: true }, { id: 'id-old-claude', name: 'claude.ai (2026-11-01)', is_active: true });
    const r = await local('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@example.com', password: 'pw', params: PARAMS }).toString() });
    assert.equal(r.status, 302);
    assert.deepEqual(revokes().map((c) => c.u.split('/').pop()), ['id-old-claude']);
    assert.ok(calls.indexOf(mints()[0]) < calls.indexOf(revokes()[0]));
    assert.equal(keys.find((k) => k.id === 'id-chatgpt').is_active, true);
  });
  it('email sign-in with a failed mint revokes nothing', async () => {
    keys.push({ id: 'id-old-claude', name: 'claude.ai (2026-11-01)', is_active: true }); mintMode = 'fail';
    const r = await local('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'a@example.com', password: 'pw', params: PARAMS }).toString() });
    assert.equal(r.status, 500);
    assert.equal(revokes().length, 0);
    assert.equal(keys[0].is_active, true);
  });
});

describe('connectors signed in with Google/GitHub before this change (JWT + refresh token)', () => {
  const seedLegacy = () => { persisted[sha(LEGACY_JWT)] = seal('rt-legacy'); };
  const noMintNoRevokeNoRefresh = () => {
    assert.equal(refreshes().length, 0, 'never refreshed');
    assert.equal(mints().length, 0, 'nothing minted');
    assert.equal(revokes().length, 0, 'nothing revoked');
    assert.deepEqual(persisted, {}, 'its stored refresh token is dropped');
  };

  it('until its JWT expires (about 4 hours) it keeps working, unchanged', async () => {
    seedLegacy(); valid.add(LEGACY_JWT);
    const init = await rpc(LEGACY_JWT, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.status, 200);
    assert.equal(await toolText(await rpc(LEGACY_JWT, 'tools/call', { name: 'recall_memories', arguments: { query: 'q' } }, init.headers.get('mcp-session-id'))), `served for ${LEGACY_JWT}`);
    assert.equal(refreshes().length, 0); assert.equal(mints().length, 0);
  });

  it('JWT expired, new session: a clean 401 sign-in prompt; no refresh, no mint, no revoke', async () => {
    seedLegacy(); keys.push({ id: 'id-other', name: 'claude.ai (2026-11-01)', is_active: true });
    const init = await rpc(LEGACY_JWT, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.status, 401);
    assert.match(init.headers.get('www-authenticate') || '', /^Bearer resource_metadata=/);
    noMintNoRevokeNoRefresh();
    assert.equal(keys[0].is_active, true, 'another connector\'s key is untouched');
  });

  it('JWT expires mid-session: the tool call answers "sign in again"; no refresh, no mint, no revoke', async () => {
    seedLegacy(); valid.add(LEGACY_JWT);
    const init = await rpc(LEGACY_JWT, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.status, 200);
    expired.add(LEGACY_JWT); calls = [];
    const out = await toolText(await rpc(LEGACY_JWT, 'tools/call', { name: 'recall_memories', arguments: { query: 'q' } }, init.headers.get('mcp-session-id')));
    assert.match(out, /sign in again/i);
    noMintNoRevokeNoRefresh();
  });
});
