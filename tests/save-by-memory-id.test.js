/**
 * save_conversation memoryId (2026-12-02): add to an existing living document by its memory id.
 * The API half is live (api #168): POST /api/v1/memories/ takes `memory_id` with mode "append" only.
 * This file proves what the connector sends, what it refuses locally (nothing sent), and that each
 * server refusal reaches the caller as a plain sentence. Exercises handleSaveConversation via the
 * built dist with the API client mocked (no live calls), like adr-036-mode-validation.
 */
import { describe, it, mock } from 'node:test';
import assert from 'node:assert';

let calls = [];
let failWith = null;
const mockMakeApiCall = mock.fn(async (path, opts) => {
  calls.push({ path, opts });
  if (failWith && path === '/api/v1/memories/' && opts?.method === 'POST') throw failWith;
  return { id: 'mem_1', memory_id: 'mem_1', updated: true };
});
mock.module('../dist/lib/api-client.js', {
  namedExports: {
    makeApiCall: mockMakeApiCall,
    sanitizeUnicode: (s) => s,
    safeErrorMessage: (e) => e?.message || 'unknown',
    wafSafeBody: (body) => body,
    getEffectiveApiKey: () => 'test-key',
    makeReadCall: mockMakeApiCall,
  },
});
const { handleSaveConversation, initHandlers } = await import('../dist/tools/handlers.js');
initHandlers({ platform: 'claude-code', getLastRecallIds: () => [], setLastRecallIds: () => {}, readCurrentSessionId: () => 'test-session-id' });

const MID = 'a7f04d80-1c2b-4e5f-8a9b-0c1d2e3f4a5b';
const SMALL = `=== CONVERSATION START ===
USER: A small test conversation under the 15K threshold, about the homie sessions program map.
ASSISTANT: Acknowledged. A response that includes the words USER: and ASSISTANT: so the summary check passes, and enough text to be over five hundred characters in total. ${'More words. '.repeat(40)}
=== END ===`;
const LARGE = `=== CONVERSATION START ===\nUSER: A long conversation over 15K characters.\nASSISTANT: ${'x'.repeat(16000)}\n=== END ===`;
const saves = () => calls.filter((c) => c.path === '/api/v1/memories/' && c.opts?.method === 'POST').map((c) => c.opts.body);
const run = async (args, err = null) => { calls = []; failWith = err; try { return (await handleSaveConversation(args)).content[0].text; } finally { failWith = null; } };
const apiErr = (status, code) => Object.assign(new Error(`API Error ${status}: {"error":"${code}"}`), { status, kind: 'client' });

describe('save_conversation memoryId: what is sent', () => {
  it('sends memory_id and no title slug; mode defaults to append', async () => {
    await run({ conversationContent: SMALL, title: 'homie/sessions program map', memoryId: MID });
    const [body] = saves();
    assert.equal(body.memory_id, MID);
    assert.equal(body.mode, 'append');
    assert.ok(!body.conversation_id, 'no conversation_id derived from the title');
    assert.notEqual(body.conversation_id_source, 'title');
  });

  it('no title and a memoryId: still no slug, memory_id sent', async () => {
    await run({ conversationContent: SMALL, memoryId: MID });
    const [body] = saves();
    assert.equal(body.memory_id, MID);
    assert.ok(!body.conversation_id);
  });

  it('explicit mode append is accepted', async () => {
    await run({ conversationContent: SMALL, memoryId: MID, mode: 'append' });
    assert.equal(saves()[0].mode, 'append');
  });

  it('a conversationId given alongside is sent too (the server checks the mismatch)', async () => {
    await run({ conversationContent: SMALL, title: 'x title', memoryId: MID, conversationId: 'homie-sessions-map' });
    const [body] = saves();
    assert.equal(body.memory_id, MID);
    assert.equal(body.conversation_id, 'homie-sessions-map');
    assert.equal(body.conversation_id_source, 'explicit');
  });

  it('the answer says it appended to the existing document', async () => {
    const text = await run({ conversationContent: SMALL, memoryId: MID });
    assert.match(text, /APPENDED/);
  });
});

describe('save_conversation memoryId: refused locally, nothing sent', () => {
  it('mode replace is refused with a clear message', async () => {
    const text = await run({ conversationContent: SMALL, memoryId: MID, mode: 'replace' });
    assert.match(text, /memoryId/);
    assert.match(text, /append/i);
    assert.equal(calls.length, 0, 'no request of any kind');
  });

  it('a bad uuid is refused', async () => {
    for (const bad of ['not-a-uuid', 'a7f04d80', 'a7f04d80-1c2b-4e5f-8a9b-0c1d2e3f4a5bX', 'homie-sessions-map']) {
      const text = await run({ conversationContent: SMALL, memoryId: bad });
      assert.match(text, /memoryId/, bad);
      assert.match(text, /uuid|id/i, bad);
      assert.equal(calls.length, 0, bad);
    }
  });

  it('content over the chunk limit is refused with a clear message', async () => {
    const text = await run({ conversationContent: LARGE, memoryId: MID });
    assert.match(text, /15,?000/);
    assert.match(text, /memoryId/);
    assert.equal(calls.length, 0);
  });
});

describe('save_conversation memoryId: server refusals become sentences', () => {
  const cases = [
    [400, 'memory_id_append_only', /append/i],
    [404, 'memory_not_found', /not found|no memory|find/i],
    [409, 'memory_has_no_conversation_id', /conversation id|key/i],
    [409, 'memory_is_a_piece', /one piece of a split document; use the base document/],
    [400, 'memory_id_conversation_id_mismatch', /conversationId/],
  ];
  for (const [status, code, expect] of cases) {
    it(`${code}`, async () => {
      const text = await run({ conversationContent: SMALL, memoryId: MID }, apiErr(status, code));
      assert.match(text, expect);
      assert.doesNotMatch(text, new RegExp(code), 'the raw code is not what the caller reads');
      assert.doesNotMatch(text, /API Error/);
    });
  }

  it('an unrelated error still shows as the usual save error', async () => {
    const text = await run({ conversationContent: SMALL, memoryId: MID }, new Error('API Error 500: boom'));
    assert.match(text, /Save Error/);
  });
});

describe('save_conversation without memoryId: unchanged', () => {
  it('a title-only save sends the same body as before (slug, source title, mode replace, no memory_id)', async () => {
    await run({ conversationContent: SMALL, title: 'My Doc Title' });
    const [body] = saves();
    assert.ok(!('memory_id' in body));
    assert.equal(body.conversation_id, 'my-doc-title');
    assert.equal(body.conversation_id_source, 'title');
    assert.equal(body.mode, 'replace');
  });

  it('an explicit conversationId save sends the same body as before', async () => {
    await run({ conversationContent: SMALL, title: 'My Doc Title', conversationId: 'doc-1', mode: 'append' });
    const [body] = saves();
    assert.ok(!('memory_id' in body));
    assert.equal(body.conversation_id, 'doc-1');
    assert.equal(body.conversation_id_source, 'explicit');
    assert.equal(body.mode, 'append');
  });

  it('replace on a large save without memoryId still chunks as before', async () => {
    await run({ conversationContent: LARGE, title: 'Big Doc', mode: 'replace' });
    assert.ok(saves().length >= 2);
    assert.ok(saves().every((b) => !('memory_id' in b)));
  });
});

describe('save_conversation memoryId: no invented title', () => {
  it('no title: no title field is sent (the document keeps its own)', async () => {
    await run({ conversationContent: SMALL, memoryId: MID });
    const [body] = saves();
    assert.ok(!('title' in body), 'no generated title');
  });

  it('a blank or placeholder title counts as none', async () => {
    for (const t of ['   ', 'Conversation 2026-12-02T10:00:00.000Z']) {
      await run({ conversationContent: SMALL, memoryId: MID, title: t });
      assert.ok(!('title' in saves()[0]), t);
    }
  });

  it('a title the caller gave is still sent', async () => {
    await run({ conversationContent: SMALL, memoryId: MID, title: 'My real title' });
    assert.equal(saves()[0].title, 'My real title');
  });

  it('without memoryId a missing title is still generated (unchanged)', async () => {
    await run({ conversationContent: SMALL, conversationId: 'doc-1' });
    assert.ok(saves()[0].title && saves()[0].title.length > 0);
  });
});

describe('save_conversation memoryId: a piece names its base document', () => {
  it('the base conversation id from the server detail is passed on', async () => {
    const err = apiErr(409, 'memory_is_a_piece');
    err.message = 'API Error 409: {"error":"memory_is_a_piece","detail":"This memory is one piece of a split document. Append to the document under its own name, conversation_id \\"my-big-doc\\". Nothing was saved."}';
    const text = await run({ conversationContent: SMALL, memoryId: MID }, err);
    assert.match(text, /one piece of a split document; use the base document/);
    assert.match(text, /my-big-doc/);
  });
});
