import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';

const tempRoot = await realpath(os.tmpdir());
const scratch = await mkdtemp(path.join(tempRoot, 'gad-writer-recovery-'));
const writer = path.join(scratch, 'writer.mjs');
const rootDir = path.join(scratch, 'archive');
const portReservation = createServer();
await new Promise((resolve) => portReservation.listen(0, '127.0.0.1', resolve));
const { port } = portReservation.address();
await new Promise((resolve) => portReservation.close(resolve));
const base = `http://127.0.0.1:${port}`;

let child;
async function start(root) {
  await writeFile(path.join(scratch, 'config.json'), JSON.stringify({ port, rootDir: root, fileNamePattern: 'session' }));
  child = spawn(process.execPath, [writer], { cwd: scratch, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ping = await fetch(base + '/ping').then((res) => res.json()).catch(() => null);
    if (ping?.service === 'gpt-auto-dictation-writer') return ping;
    await delay(50);
  }
  assert.fail('Temporary writer did not start');
}

async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  child = null;
}

const background = await readFile(new URL('../../extension/background.js', import.meta.url), 'utf8');
let mockedResponse;
let listener;
const noOpListener = { addListener() {} };
vm.runInNewContext(background, {
  AbortSignal,
  fetch: (url, options) => mockedResponse ?? fetch(url.replace('http://127.0.0.1:8799', base), options),
  chrome: {
    action: { onClicked: noOpListener },
    runtime: { onStartup: noOpListener, onInstalled: noOpListener, onMessage: { addListener(fn) { listener = fn; } } }
  }
});

const job = {
  saveId: 'synthetic-segment-1',
  course: '合成测试',
  at: '2026-11-27T08:10:00.000Z',
  sessionStart: '2026-11-27T08:00:00.000Z',
  url: 'https://gemini.google.com/app/fixture',
  user: '原始转录 🚀',
  assistant: '第一段模拟回答'
};
function relay(payload) {
  return new Promise((resolve) => {
    const channelOpen = listener({ type: 'relaySave', payload }, { origin: 'https://gemini.google.com' }, resolve);
    assert.equal(channelOpen, true);
  });
}

function save(payload, origin) {
  return fetch(base + '/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(payload)
  });
}

async function fragmentedSave(payload) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const split = bytes.indexOf(Buffer.from('🚀')) + 1;
  const result = Promise.withResolvers();
  const req = request(base + '/save', { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
    res.setEncoding('utf8');
    let text = '';
    res.on('data', (data) => { text += data; });
    res.on('end', () => result.resolve({ status: res.statusCode, ...JSON.parse(text) }));
  });
  req.on('error', result.reject);
  await new Promise((resolve) => req.write(bytes.subarray(0, split), resolve));
  await delay(60);
  req.end(bytes.subarray(split));
  return result.promise;
}

try {
  await copyFile(new URL('../../writer/writer.mjs', import.meta.url), writer);

  const offline = await relay(job);
  assert.equal(offline.ok, false);
  assert.equal(offline.retryable, true);

  await start('');
  const unconfigured = await relay(job);
  assert.equal(unconfigured.code, 'missing_root');
  assert.equal(unconfigured.retryable, true);
  const rootSelected = await fetch(base + '/set-root', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rootDir })
  });
  assert.equal(rootSelected.status, 200);

  mockedResponse = new Response('<html>Other server</html>', { status: 200 });
  assert.equal((await relay(job)).ok, false);
  mockedResponse = Response.json({ ok: true, file: 'unexpected.md', saveId: 'wrong-id' });
  assert.equal((await relay(job)).ok, false);
  mockedResponse = undefined;

  const first = await relay(job);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const firstBytes = await readFile(first.file);
  assert.match(firstBytes.toString(), /原始转录 🚀/);
  assert.match(firstBytes.toString(), /Gemini 网页音频转录与本地归档/);
  assert.match(firstBytes.toString(), /\*\*Gemini 回答 \/ 处理结果\*\*/);

  await stop();
  await start(rootDir);
  const retries = await Promise.all([relay(job), relay(job)]);
  assert.ok(retries.every((receipt) => receipt.ok && receipt.duplicate && receipt.file === first.file));
  assert.deepEqual(await readFile(first.file), firstBytes);

  const conflict = await relay({ ...job, assistant: '同编号但不同回答' });
  assert.equal(conflict.code, 'save_content_changed');
  assert.equal(conflict.retryable, false);
  assert.deepEqual(await readFile(first.file), firstBytes);

  const denied = await save({ ...job, saveId: 'rejected' }, 'https://gemini.google.com.example.invalid');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const authorized = await save(job, 'https://gemini.google.com');
  assert.equal(authorized.headers.get('access-control-allow-origin'), 'https://gemini.google.com');
  assert.equal((await authorized.json()).duplicate, true);
  const restricted = await fetch(base + '/root-candidates', { headers: { origin: 'https://gemini.google.com' } });
  assert.equal(restricted.status, 403);
  assert.equal(restricted.headers.get('access-control-allow-origin'), null);

  const second = { ...job, index: 2, saveId: 'synthetic-segment-2', assistant: '第二段模拟回答' };
  // Reproduce a legacy incomplete append, including a dangling UTF-8 byte.
  await writeFile(first.file, Buffer.concat([firstBytes, Buffer.from('<!-- gad-save-start:synthetic-segment-2 -->\n未完成'), Buffer.from([0xf0])]));
  const appended = await fragmentedSave(second);
  assert.equal(appended.status, 200);
  assert.equal(appended.file, first.file);
  const completed = await readFile(first.file);
  assert.ok(firstBytes.equals(completed.subarray(0, firstBytes.length)));
  assert.doesNotMatch(completed.toString(), /未完成|\ufffd/);
  assert.equal(completed.toString().match(/原始转录 🚀/g)?.length, 2);
  assert.equal(completed.toString().match(/gad-save-end:synthetic-segment-2/g)?.length, 1);

  // Temporarily make the target path unwritable without changing the confirmed archive.
  const protectedFile = first.file + '.protected';
  await rename(first.file, protectedFile);
  await mkdir(first.file);
  const third = { ...job, index: 3, saveId: 'synthetic-segment-3', assistant: '失败后恢复的模拟回答' };
  const temporarilyUnavailable = await relay(third);
  assert.equal(temporarilyUnavailable.ok, false);
  assert.equal(temporarilyUnavailable.retryable, true);
  assert.deepEqual(await readFile(protectedFile), completed);
  await rmdir(first.file);
  await rename(protectedFile, first.file);
  assert.equal((await relay(third)).ok, true);
  assert.equal((await relay(third)).duplicate, true);
  assert.deepEqual(await readdir(path.dirname(first.file)), ['session.md']);
  assert.match(await readFile(first.file, 'utf8'), /失败后恢复的模拟回答/);

  console.log('Writer recovery passed: offline, missing root, confirmation, restart, Unicode, idempotency, conflict, file failure, Gemini origin');
} finally {
  await stop();
  const target = await realpath(scratch);
  assert.equal(path.dirname(target), tempRoot);
  assert.match(path.basename(target), /^gad-writer-recovery-/);
  await rm(target, { recursive: true, force: true });
}
