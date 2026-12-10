import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../../extension/chatgpt-attachments.js', import.meta.url), 'utf8');
const origin = 'https://chatgpt.com';
const file = { id: 'file_example', name: 'Übung.pdf', mimeType: 'application/pdf', size: 9 };

function harness(replies) {
  const calls = [];
  const env = vm.createContext({ location: { origin }, URL, AbortSignal, Uint8Array, btoa,
    fetch: async (url, options) => {
      calls.push({ url, options });
      assert(replies.length, 'unexpected network request');
      return replies.shift();
    } });
  vm.runInContext(source, env);
  return { api: env.GadChatAttachments, calls };
}

test('discovers document-only user messages on the selected branch and ignores private or abandoned turns', async () => {
  const node = (parent, role, id, metadata) => ({ parent, message: { author: { role }, id, metadata } });
  const metadata = { attachments: [file, { ...file, id: 'file_different' }, { ...file, id: '../invalid' }] };
  const conversation = { id: 'lesson', current_node: 'last', mapping: {
    root: { parent: null }, turn: node('root', 'user', 'm1', metadata),
    hidden: node('turn', 'user', 'm2', { ...metadata, is_visually_hidden_from_conversation: true }),
    last: node('hidden', 'assistant', 'm3', metadata), other: node('root', 'user', 'abandoned', metadata)
  } };
  const { api } = harness([Response.json({ accessToken: 'test' }), Response.json(conversation)]);
  const rows = await api.listConversation('lesson');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].messageId, 'm1');
  assert.deepEqual(Array.from(rows[0].files, f => f.id), ['file_example', 'file_different']);
});

test('downloads signed bytes without passing account credentials to the file host', async () => {
  const bytes = Buffer.from('%PDF-1.7\n');
  const signedUrl = 'https://files.oaiusercontent.com/example?signature=test';
  const { api, calls } = harness([Response.json({ accessToken: 'test' }), Response.json({ download_url: signedUrl }), new Response(bytes)]);
  assert.deepEqual(Buffer.from(await api.getBytes(file, { conversationId: 'lesson' })), bytes);
  assert.equal(calls[1].options.headers.authorization, 'Bearer test');
  assert.equal(calls[2].options.credentials, 'omit');
  assert.equal(calls[2].options.headers, undefined);
  const large = Buffer.alloc(80000, 0x95);
  assert.equal(api.toBase64(large), large.toString('base64'));
});

test('reports expired, mismatched and unavailable originals', async () => {
  const descriptor = { download_url: '/backend-api/estuary/content?id=test' };
  for (const [result, message] of [
    [new Response(null, { status: 410 }), /410/],
    [new Response('short'), /字节数/],
    [new Response('<html>', { headers: { 'content-type': 'text/html' } }), /网页/]
  ]) {
    const { api } = harness([Response.json({ accessToken: 'test' }), Response.json(descriptor), result]);
    await assert.rejects(api.getBytes(file, { conversationId: 'lesson' }), message);
  }
  const { api, calls } = harness([Response.json({ accessToken: 'test' }), Response.json({ download_url: 'https://other.invalid/file' })]);
  await assert.rejects(api.getBytes(file, { conversationId: 'lesson' }), /来源/);
  assert.equal(calls.length, 2);
  await assert.rejects(api.getBytes({ ...file, size: 32 * 1024 * 1024 + 1 }, { conversationId: 'lesson' }), /32 MiB/);
  assert.equal(calls.length, 2);
});
