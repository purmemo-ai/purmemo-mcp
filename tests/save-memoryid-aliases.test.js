/**
 * save_conversation publishes memoryId, but ONLY that exact key means "save by id". The generic aliases
 * (id, memory_id, memoryID) must not turn into a memoryId save for this tool: on main those keys were
 * ignored and the save went by title slug. Other tools keep their aliases.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { checkToolInput } from '../dist/lib/tool-input.js';

const SAVE = { name: 'save_conversation', inputSchema: { type: 'object', properties: { conversationContent: { type: 'string' }, title: { type: 'string' }, conversationId: { type: 'string' }, memoryId: { type: 'string' } }, required: ['conversationContent'] } };
const DETAILS = { name: 'get_memory_details', inputSchema: { type: 'object', properties: { memoryId: { type: 'string' } }, required: ['memoryId'] } };
const TOOLS = [SAVE, DETAILS];
const UUID = 'd5463fbc-99c1-4b8a-b6a1-07f712015bdc';
const BODY = 'x'.repeat(600);

describe('save_conversation: memoryId takes no aliases', () => {
  for (const alias of ['id', 'memory_id', 'memoryID']) {
    it(`${alias} is left alone (unknown, ignored), as on main`, () => {
      const r = checkToolInput('save_conversation', { conversationContent: BODY, title: 'T', [alias]: 'my-doc' }, TOOLS);
      assert.equal(r.error, undefined);
      assert.equal('memoryId' in r.args, false);
      assert.deepEqual(r.mapped, []);
      assert.ok(r.unknown.includes(alias));
    });
  }

  it('the exact key memoryId passes through', () => {
    const r = checkToolInput('save_conversation', { conversationContent: BODY, memoryId: UUID }, TOOLS);
    assert.equal(r.args.memoryId, UUID);
  });

  it('other aliases on save_conversation still map (content, conversation_id)', () => {
    const r = checkToolInput('save_conversation', { content: BODY, conversation_id: 'doc-1' }, TOOLS);
    assert.equal(r.args.conversationContent, BODY);
    assert.equal(r.args.conversationId, 'doc-1');
  });

  it('get_memory_details still maps id and memory_id to memoryId', () => {
    assert.equal(checkToolInput('get_memory_details', { id: UUID }, TOOLS).args.memoryId, UUID);
    assert.equal(checkToolInput('get_memory_details', { memory_id: UUID }, TOOLS).args.memoryId, UUID);
  });
});
