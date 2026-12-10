import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { exportConversationWithAttachments } from './local-export-attachments.mjs';
import { exportConversation } from './local-export.mjs';
import { connectPinnedBrowser } from './local-export-pinned-browser.mjs';

const helper = new URL('../../extension/chatgpt-attachments.js', import.meta.url);
const helperSource = readFileSync(helper, 'utf8');
const { collect } = createRequire(import.meta.url)(fileURLToPath(helper));
const targetId = 'c'.repeat(32);
const conversationId = '00000000-0000-0000-0000-000000000001';
const node = (id, parent, role, files, parts = []) => ({
  parent, message: { id, author: { role }, content: { parts }, metadata: { attachments: files } }
});
const attachment = (id, name, size, mimeType = 'application/pdf') => ({ id, name, size, mime_type: mimeType });
const one = Buffer.from('PDF content A');
const two = Buffer.from('PDF content B');
const picture = Buffer.alloc(410000, 42);
const payload = {
  id: conversationId, title: '2026-12-10 15:14 测试课程', current_node: 'answer',
  mapping: {
    one: node('m1', null, 'user', [attachment('file_one', '讲义(1.pdf', one.length)]),
    two: node('m2', 'one', 'user', [attachment('file_two', '讲义(1.pdf', two.length)]),
    image: node('m3', 'two', 'user', [attachment('file_image', '原图.png', picture.length, 'image/png')],
      [{ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_image', size_bytes: picture.length }]),
    answer: node('m4', 'image', 'assistant', [], ['已收到']),
    offBranch: node('other', 'one', 'user', [attachment('file_other', '其他分支.pdf', 5)])
  }
};

const bytesById = new Map([['file_one', one], ['file_two', two], ['file_image', picture]]);
let secondAvailable = false;
const downloads = [];
const token = 'fixture-token';
const origin = 'https://chatgpt.com';
const signedHost = 'https://fixture.oaiusercontent.com';
async function pageFetch(url, options) {
  const parsed = new URL(url, origin);
  if (parsed.pathname === '/api/auth/session') return Response.json({ accessToken: token });
  if (parsed.origin === origin) assert.equal(options.headers?.authorization ?? options.headers?.Authorization, 'Bearer ' + token);
  if (parsed.pathname === '/backend-api/conversation/' + conversationId) return Response.json(payload);
  const match = parsed.pathname.match(/^\/backend-api\/files\/(file_\w+)\/download$/);
  if (match) {
    downloads.push(match[1]);
    if (match[1] === 'file_two' && !secondAvailable) return new Response(null, { status: 410 });
    const bytes = bytesById.get(match[1]);
    return Response.json({ download_url: signedHost + '/' + match[1] + '?opaque=fixture-signature', file_size_bytes: bytes.length });
  }
  assert.equal(parsed.origin, signedHost);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.headers, undefined);
  return new Response(bytesById.get(parsed.pathname.slice(1)), { headers: { 'content-type': 'application/octet-stream' } });
}

class FixtureSocket extends EventTarget {
  readyState = 1;
  context = createContext({ URL, AbortSignal, Uint8Array, btoa, location: { origin }, fetch: pageFetch });
  constructor(url) {
    super();
    assert.equal(url, 'ws://127.0.0.1:9224/devtools/page/' + targetId);
    this.context.window = this.context;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  async send(data) {
    const { id, method, params } = JSON.parse(data);
    let result;
    if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'frame', url: origin + '/c/' + conversationId } } };
    else if (method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
    else {
      assert.equal(method, 'Runtime.evaluate');
      assert.equal(params.contextId, 7);
      try { result = { result: { value: await runInContext(params.expression, this.context) } }; }
      catch { result = { exceptionDetails: {} }; }
    }
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

const fetchTargets = async url => {
  assert.equal(url, 'http://127.0.0.1:9224/json/list');
  return Response.json([
    { id: 'a'.repeat(32), type: 'page', url: 'https://chatgpt.com.other.invalid/' },
    { id: targetId, type: 'page', url: origin + '/c/' + conversationId }
  ]);
};
const configuration = { port: 9224, targetId, helperSource, fetchTargets, Socket: FixtureSocket };
await assert.rejects(() => connectPinnedBrowser({ ...configuration, port: 9222 }), /9224/);
await assert.rejects(() => connectPinnedBrowser({ ...configuration, targetId: 'a'.repeat(32) }), /chatgpt.com/);

const temp = mkdtempSync(path.join(tmpdir(), 'gad-local-attachments-'));
const outputDir = path.join(temp, 'archive');
const course = '测试课程';
const local = path.join(temp, '本地课件', '讲义(1.pdf');
mkdirSync(path.dirname(local), { recursive: true });
writeFileSync(local, one);
const browser = await connectPinnedBrowser(configuration);
try {
  assert.deepEqual(await browser.getConversation(conversationId), payload);
  const archive = () => exportConversationWithAttachments({ payload, course, outputDir, collect, getBytes: browser.getBytes, localFiles: [local] });
  const readManifest = result => JSON.parse(readFileSync(result.paths.attachmentManifest, 'utf8'));
  const primary = exportConversation({ payload, course, outputDir });
  const manualDirectory = path.join(outputDir, '附件', path.basename(primary.paths.markdown, '.md'));
  mkdirSync(manualDirectory, { recursive: true });
  const manualList = path.join(manualDirectory, '附件清单.md');
  writeFileSync(manualList, '已有手工清单');
  const offline = await exportConversationWithAttachments({ payload, course, outputDir, collect, localFiles: [local] });
  assert.equal(offline.attachments.declared, 3);
  assert.equal(offline.paths.attachments, manualDirectory + '（冲突2）' + path.sep + '附件清单.md');
  assert.equal(readFileSync(manualList, 'utf8'), '已有手工清单');
  assert.deepEqual(readManifest(offline).entries.map(x => x.status), ['metadata_only', 'metadata_only', 'metadata_only']);
  const markdown = readFileSync(offline.paths.markdown, 'utf8');
  const originalIndex = readdirSync(outputDir).filter(x => x.endsWith('.md'));
  const first = await archive();
  const firstEntries = readManifest(first).entries;
  assert.deepEqual(firstEntries.map(x => x.status), ['local_verified', 'expired', 'saved']);
  assert.deepEqual(firstEntries.map(x => x.messageId), ['m1', 'm2', 'm3']);
  assert.equal(firstEntries[0].path, local);
  assert.equal(firstEntries[1].localCandidateUnverified, true);
  assert.deepEqual(readFileSync(firstEntries[2].path), picture);
  assert.ok(firstEntries[2].path.startsWith(path.join(path.dirname(first.paths.attachments), '原件') + path.sep));
  assert.match(readFileSync(first.paths.attachments, 'utf8'), /下载链接已失效或文件已删除/);
  assert.match(readFileSync(first.paths.attachments, 'utf8'), /%281\.pdf/);
  assert.doesNotMatch(JSON.stringify(readManifest(first)), /fixture-(?:token|signature)/);
  secondAvailable = true;
  writeFileSync(first.paths.attachments, '手工编辑归档清单');
  const second = await archive();
  const full = readManifest(second).entries;
  assert.deepEqual(full.map(x => x.status), ['local_verified', 'saved', 'saved']);
  assert.deepEqual(readFileSync(full[1].path), two);
  assert.deepEqual(downloads, ['file_one', 'file_two', 'file_image', 'file_two']);
  assert.equal(readFileSync(first.paths.attachments, 'utf8'), '手工编辑归档清单');
  assert.equal(second.paths.attachments, path.join(path.dirname(first.paths.attachments), '附件清单（冲突2）.md'));
  assert.equal(second.paths.markdown, offline.paths.markdown);
  assert.equal(readFileSync(second.paths.markdown, 'utf8'), markdown);
  assert.deepEqual(readdirSync(outputDir).filter(x => x.endsWith('.md')), originalIndex);
  assert.deepEqual(await archive(), second);
  assert.deepEqual(downloads, ['file_one', 'file_two', 'file_image', 'file_two']);
  assert.doesNotMatch(JSON.stringify(second), /fixture-(?:token|signature)/);
  const legacy = readManifest(second);
  const originalImage = legacy.entries[2];
  const visibleImage = originalImage.path;
  originalImage.path = path.join(path.dirname(second.paths.attachmentManifest), 'files', originalImage.sha256, originalImage.name);
  mkdirSync(path.dirname(originalImage.path), { recursive: true });
  renameSync(visibleImage, originalImage.path);
  writeFileSync(second.paths.attachmentManifest, JSON.stringify(legacy));
  assert.deepEqual(await archive(), second);
  assert.deepEqual(downloads, ['file_one', 'file_two', 'file_image', 'file_two']);
  assert.deepEqual(readFileSync(visibleImage), picture);

  const equalNames = await exportConversationWithAttachments({
    payload, course, outputDir: path.join(temp, 'without-local-files'), collect,
    getBytes: async file => bytesById.get(file.id)
  });
  const [storedOne, storedTwo] = readManifest(equalNames).entries;
  assert.equal(path.basename(storedOne.path), path.basename(storedTwo.path));
  assert.notEqual(storedOne.path, storedTwo.path);
  assert.deepEqual(readFileSync(storedOne.path), one);
  assert.deepEqual(readFileSync(storedTwo.path), two);
  console.log('mobile attachment export tests passed');
} finally {
  browser.close();
  const actual = path.resolve(temp);
  if (path.dirname(actual) !== path.resolve(tmpdir()) || !path.basename(actual).startsWith('gad-local-attachments-')) throw new Error('拒绝清理测试目录以外的路径');
  rmSync(actual, { recursive: true, force: true });
}
