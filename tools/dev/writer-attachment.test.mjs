import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';

const tempRoot = await realpath(os.tmpdir());
const scratch = await mkdtemp(path.join(tempRoot, 'gad-writer-attachment-'));
const writer = path.join(scratch, 'writer.mjs');
const rootDir = path.join(scratch, 'archive');
const pickedDir = path.join(scratch, 'picked');
const outside = path.join(scratch, 'sentinel');
const course = '合成课程';
const courseFolder = path.join(rootDir, '映射课程');
const rawFolder = path.join(courseFolder, '原始录音');
const data = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a]);
const sha256 = createHash('sha256').update(data).digest('hex');
const markupName = '测量 [A] (1) #%.pdf';
const payload = {
  course,
  name: markupName,
  conversationId: 'test-conversation',
  messageId: 'message-a',
  sessionStart: '2026-12-10T08:30:00.000Z',
  dataBase64: data.toString('base64'),
  expectedSize: data.length
};
const manifestName = '附件-会话-test-conversation.md';
const extensionOrigin = 'chrome-extension://' + 'a'.repeat(32);
let base;
let child;

before(async () => {
  await Promise.all([rootDir, pickedDir, outside].map((dir) => mkdir(dir)));
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  base = 'http://127.0.0.1:' + port;
  await copyFile(new URL('../../writer/writer.mjs', import.meta.url), writer);
  await writeFile(path.join(scratch, 'config.json'), JSON.stringify({
    port, rootDir, courses: [course], courseDirs: { [course]: '映射课程' }, subDir: '原始录音'
  }));
  // Exercise the real token lifecycle with a synthetic folder picker receipt.
  const picker = [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const exec = cp.execFile;',
    "cp.execFile = (file, args, opts, cb) => file === 'powershell.exe'",
    '  ? queueMicrotask(() => cb(null, process.env.GAD_TEST_PICKED_FOLDER, \'\'))',
    '  : exec(file, args, opts, cb);',
    'syncBuiltinESMExports();'
  ].join('\n');
  child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(picker), writer], {
    cwd: scratch, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, GAD_TEST_PICKED_FOLDER: pickedDir }
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ping = await fetch(base + '/ping').then((r) => r.json()).catch(() => null);
    if (ping?.service === 'gpt-auto-dictation-writer') {
      assert.equal(ping.version, '1.5.4');
      return;
    }
    await delay(50);
  }
  assert.fail('Temporary writer did not start');
});

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  const target = await realpath(scratch);
  assert.equal(path.dirname(target), tempRoot);
  assert.match(path.basename(target), /^gad-writer-attachment-/);
  await rm(target, { recursive: true, force: true });
});

async function post(route, raw, extraHeaders = {}) {
  const response = await fetch(base + '/archive/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-gad-archive': '1', ...extraHeaders },
    body: typeof raw === 'string' ? raw : JSON.stringify(raw)
  });
  return { status: response.status, headers: response.headers, ...(await response.json()) };
}

const write = (value, headers) => post('write-attachment', value, headers);

test('requires the archive header and rejects website origins', async () => {
  for (const headers of [{ 'x-gad-archive': '0' }, { origin: 'https://chatgpt.com' }, { origin: 'null' }]) {
    const denied = await write(payload, headers);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  }
  const preflight = await fetch(base + '/archive/write-attachment', { method: 'OPTIONS', headers: { origin: extensionOrigin } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), extensionOrigin);
  assert.match(preflight.headers.get('access-control-allow-headers'), /x-gad-archive/);
});

test('relays binary uploads and creates one escaped, stable manifest entry per file', async () => {
  const script = await readFile(new URL('../../extension/background.js', import.meta.url), 'utf8');
  const ignored = { addListener() {} };
  let onMessage;
  let timeout;
  vm.runInNewContext(script, {
    fetch: (url, options) => fetch(url.replace('http://127.0.0.1:8799', base), options),
    AbortSignal: { timeout(ms) { timeout = ms; return AbortSignal.timeout(ms); } },
    chrome: { action: { onClicked: ignored }, runtime: {
      onStartup: ignored, onInstalled: ignored, onMessage: { addListener(fn) { onMessage = fn; } }
    } }
  });
  const send = (file) => new Promise((resolve) => {
    assert.equal(onMessage({ type: 'archiveWriter', action: 'writeAttachment', payload: file }, {}, resolve), true);
  });
  const first = await send(payload);
  const expectedPath = '附件/' + sha256 + '/' + markupName;
  assert.equal(timeout, 90000);
  assert.equal(first.status, 200);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.relativePath, expectedPath);
  assert.equal(first.sha256, sha256);
  assert.equal(first.size, data.length);
  assert.deepEqual(await readFile(path.join(rawFolder, first.relativePath)), data);
  const repeats = await Promise.all([send(payload), send(payload)]);
  assert.ok(repeats.every((receipt) => receipt.ok && receipt.duplicate && receipt.relativePath === expectedPath));

  const otherBytes = Buffer.from('other content with the same name');
  const second = await send({ ...payload, dataBase64: otherBytes.toString('base64'), expectedSize: otherBytes.length });
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, false);
  assert.notEqual(second.relativePath, first.relativePath);
  assert.deepEqual(await readFile(path.join(rawFolder, second.relativePath)), otherBytes);
  assert.deepEqual(await readdir(path.join(rawFolder, '附件', sha256)), [markupName]);

  const manifest = await readFile(path.join(rawFolder, manifestName), 'utf8');
  assert.match(manifest, /会话标识：test-conversation/);
  assert.match(manifest, /开始时间：2026-12-10T08:30:00.000Z/);
  assert.match(manifest, /\\\[A\\\]/);
  assert.match(manifest, /%5BA%5D%20%281%29%20%23%25\.pdf/);
  assert.equal(manifest.split('\n').filter((line) => line.startsWith('- [')).length, 2);
  const other = await send({ ...payload, conversationId: 'another-conversation' });
  assert.equal(other.duplicate, true);
  assert.match(await readFile(path.join(rawFolder, '附件-会话-another-conversation.md'), 'utf8'), /测量/);
});

test('reuses matching materials in 课件 or the course root and links from 原始录音', async () => {
  const materials = path.join(courseFolder, '课件');
  await mkdir(materials);
  await writeFile(path.join(materials, '课表.xlsx'), data);
  const result = await write({ ...payload, subDir: '', name: '课表.xlsx' }, { origin: extensionOrigin });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('access-control-allow-origin'), extensionOrigin);
  assert.equal(result.duplicate, true);
  assert.equal(result.relativePath, '课件/课表.xlsx');
  assert.match(await readFile(path.join(courseFolder, manifestName), 'utf8'), /%E8%AF%BE%E4%BB%B6\//);

  const timestamp = Date.parse(payload.sessionStart);
  const fromSubdir = { ...payload, conversationId: 'course-materials', sessionStart: timestamp };
  const sibling = await write({ ...fromSubdir, name: '课表.xlsx' });
  assert.equal(sibling.duplicate, true);
  assert.equal(sibling.relativePath, '../课件/课表.xlsx');
  await writeFile(path.join(courseFolder, '补充资料.pdf'), data);
  const direct = await write({ ...fromSubdir, name: '补充资料.pdf' });
  assert.equal(direct.duplicate, true);
  assert.equal(direct.relativePath, '../补充资料.pdf');
  const manifest = await readFile(path.join(rawFolder, '附件-会话-course-materials.md'), 'utf8');
  assert.match(manifest, /\(\.\.\/%E8%AF%BE%E4%BB%B6\//);
  assert.match(manifest, /\(\.\.\/%E8%A1%A5%E5%85%85/);
  assert.match(manifest, /开始时间：2026-12-10T08:30:00.000Z/);

  const differs = await write({ ...payload, subDir: '', name: '课表.xlsx', dataBase64: 'Zg==', expectedSize: 1 });
  assert.equal(differs.ok, true);
  assert.match(differs.relativePath, /^附件\//);
});

test('uses a folder picker token without creating a course manifest or consulting another directory', async () => {
  let picked = await post('choose-folder', {});
  while (picked.pending) {
    await delay(10);
    picked = await post('choose-folder', { ticket: picked.ticket });
  }
  assert.equal(picked.ok, true);
  const attachment = { token: picked.token, name: '课表.xlsx', dataBase64: payload.dataBase64 };
  const success = await write(attachment);
  assert.equal(success.ok, true);
  assert.equal(success.duplicate, false);
  assert.equal(success.relativePath, '附件/' + sha256 + '/课表.xlsx');
  assert.deepEqual(await readdir(pickedDir), ['附件']);

  await copyFile(path.join(rawFolder, manifestName), path.join(pickedDir, manifestName));
  const listed = await post('read-folder', { token: picked.token });
  assert.ok(listed.entries.every((entry) => entry.conversationId !== payload.conversationId));
  assert.equal((await write({ ...attachment, course })).status, 400);
  assert.equal((await write({ ...attachment, subDir: '另一个目录' })).status, 400);
  assert.equal((await write({ ...attachment, token: 'unknown' })).code, 'archive_folder_expired');

  await rename(pickedDir, path.join(scratch, 'previously-picked'));
  await symlink(outside, pickedDir, 'junction');
  assert.equal((await write(attachment)).code, 'invalid_path');
  assert.deepEqual(await readdir(outside), []);
});

test('rejects invalid names, forged paths, ambiguous documents, and non-canonical Base64', async () => {
  for (const change of [
    { name: '../逃逸.pdf' }, { name: 'C:\\伪路径.pdf' }, { name: '数据.xlsx:stream' }, { name: '...' },
    { subDir: '..' }, { course: 'C:/伪路径' }, { rootDir: outside }, { conversationId: '../伪造' },
    { conversationId: undefined }, { messageId: 123 }, { sessionStart: 'invalid' },
    { dataBase64: 'Zg' }, { dataBase64: 'Zh==' }, { dataBase64: 'Z g=' },
    { dataBase64: 'Zg=\n' }, { dataBase64: 'QQ==junk' }, { expectedSize: -1 }
  ]) {
    assert.equal((await write({ ...payload, ...change })).status, 400, JSON.stringify(change));
  }
  assert.equal((await write('null')).status, 400);
  assert.equal((await write('{')).status, 400);
  assert.equal((await write({ ...payload, expectedSize: 1 })).code, 'attachment_size_mismatch');
  const sanitized = await write({ ...payload, name: 'COM¹?.pdf' });
  assert.equal(sanitized.ok, true);
  assert.match(sanitized.relativePath, /\/COM¹_\.pdf$/);
  const device = await write({ ...payload, name: 'COM¹.pdf' });
  assert.equal(device.ok, true);
  assert.match(device.relativePath, /\/_COM¹\.pdf$/);
  const empty = await write({ ...payload, name: 'empty.txt', dataBase64: '', expectedSize: 0 });
  assert.equal(empty.ok, true);
  assert.equal((await stat(path.join(rawFolder, empty.relativePath))).size, 0);
});

test('blocks linked course, subdirectory, attachment and manifest paths without touching the target', async () => {
  await symlink(outside, path.join(rootDir, 'linked-course'), 'junction');
  await symlink(outside, path.join(courseFolder, 'linked-subdir'), 'junction');
  const linkedAttachments = path.join(courseFolder, 'linked-attachments');
  await mkdir(linkedAttachments);
  await symlink(outside, path.join(linkedAttachments, '附件'), 'junction');
  const linkedDigest = path.join(courseFolder, 'linked-digest');
  await mkdir(path.join(linkedDigest, '附件'), { recursive: true });
  await symlink(outside, path.join(linkedDigest, '附件', sha256), 'junction');
  await symlink(outside, path.join(rawFolder, '附件-会话-linked-manifest.md'), 'junction');
  for (const change of [
    { course: 'linked-course' }, { subDir: 'linked-subdir' }, { subDir: 'linked-attachments' },
    { subDir: 'linked-digest' }, { conversationId: 'linked-manifest' }
  ]) {
    const blocked = await write({ ...payload, ...change });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.code, 'invalid_path');
  }
  assert.deepEqual(await readdir(outside), []);
});

test('preserves existing bytes when the hashed path contains a different file', async () => {
  const expectedDir = path.join(rawFolder, '附件', sha256);
  const conflict = path.join(expectedDir, 'conflict.csv');
  const before = Buffer.alloc(data.length, 0x7d);
  await writeFile(conflict, before);
  const denied = await write({ ...payload, name: 'conflict.csv' });
  assert.equal(denied.status, 409);
  assert.equal(denied.code, 'attachment_conflict');
  assert.deepEqual(await readFile(conflict), before);
});

test('stores an exact 32 MiB original and rejects larger originals and bodies', async () => {
  const limit = 32 * 1024 * 1024;
  const bytes = Buffer.alloc(limit, 0xa5);
  const large = { ...payload, name: 'large.bin', dataBase64: bytes.toString('base64'), expectedSize: bytes.length };
  const saved = await write(large);
  assert.equal(saved.ok, true);
  assert.equal(saved.size, limit);
  assert.equal(saved.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await readFile(path.join(rawFolder, saved.relativePath)), bytes);
  const excess = await write({
    ...payload, name: 'over-limit.bin', expectedSize: undefined, dataBase64: Buffer.alloc(limit + 1).toString('base64')
  });
  assert.equal(excess.status, 413);
  assert.equal(excess.code, 'attachment_too_large');
  const tooBigBody = await write({ ...payload, dataBase64: 'A'.repeat(large.dataBase64.length + 20 * 1024) });
  assert.equal(tooBigBody.status, 413);
  assert.equal(tooBigBody.code, 'attachment_too_large');
});
