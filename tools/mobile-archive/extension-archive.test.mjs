import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.style = {};
    this.attributes = {};
    this.textContent = '';
  }

  append(...elements) { this.children.push(...elements); }
  appendChild(element) { this.append(element); }
  set innerHTML(value) { assert.equal(value, ''); this.children = []; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] || null; }
  querySelector() { return null; }
}

function elements(node, matches) {
  return [node, ...node.children.flatMap((child) => elements(child, matches))].filter(matches);
}

async function availablePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  return port;
}

function makePayload(id) {
  const message = (role, text) => ({ author: { role }, status: 'finished_successfully', content: { parts: [text] } });
  const firstMessage = id === 'mock-named' ? '本会话命名为：2026-11-18-15:00' : '合成课堂记录 ' + id;
  const payload = {
    current_node: 'assistant',
    is_complete: id !== 'mock-incomplete',
    message_count: 2,
    mapping: {
      user: { parent: null, message: message('user', firstMessage) },
      assistant: { parent: 'user', message: message('assistant', '合成回答') }
    }
  };
  if (id === 'mock-selected') {
    payload.mapping.upload = {
      parent: 'user',
      message: { ...message('user', ''), id: 'mock-upload', files: [
        { id: 'file-original', name: '课堂 (1).pdf' }, { id: 'file-late', name: '补回.txt' }
      ] }
    };
    payload.mapping.assistant.parent = 'upload';
    payload.message_count += 1;
  }
  return payload;
}

test('archive UI previews, selects and saves only chosen sessions to the authorized folder', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gad-extension-archive-test-'));
  let writer;
  let writerExit;
  try {
    const selectedFolder = path.join(root, '选择的归档');
    const automaticFolder = path.join(root, '实时转录目录');
    const pickerResult = path.join(root, 'picker.json');
    mkdirSync(selectedFolder);
    mkdirSync(automaticFolder);
    writeFileSync(pickerResult, JSON.stringify(''), 'utf8');
    const available = await availablePort();
    writeFileSync(path.join(root, 'config.json'), JSON.stringify({ port: available, rootDir: automaticFolder }), 'utf8');
    copyFileSync(new URL('../../writer/writer.mjs', import.meta.url), path.join(root, 'writer.mjs'));

    // Stub only the native dialog. The actual writer process uses its HTTP and disk code.
    const pickerModule = path.join(root, 'mock-picker.mjs');
    writeFileSync(pickerModule, [
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'childProcess.execFile = (_file, _args, _options, done) => {',
      "  setTimeout(() => done(null, JSON.parse(fs.readFileSync(process.env.GAD_TEST_PICKER_RESULT, 'utf8'))), 2);",
      '};',
      'const openOriginal = fs.openSync;',
      'fs.openSync = (filename, flags, ...args) => {',
      "  if (flags === 'r' && typeof filename === 'string' && path.basename(filename) === 'blocked-synthetic.md') {",
      "    throw Object.assign(new Error('synthetic unreadable Markdown'), { code: 'EACCES' });",
      '  }',
      '  return openOriginal(filename, flags, ...args);',
      '};',
      'syncBuiltinESMExports();'
    ].join('\n'), 'utf8');
    writer = spawn(process.execPath, ['--import', pathToFileURL(pickerModule).href, path.join(root, 'writer.mjs')], {
      windowsHide: true, env: { ...process.env, GAD_TEST_PICKER_RESULT: pickerResult }
    });
    writerExit = once(writer, 'exit');
    let output = '';
    writer.stdout.on('data', (chunk) => { output += chunk; });
    writer.stderr.on('data', (chunk) => { output += chunk; });
    for (let attempt = 0; attempt < 100 && !output.includes('127.0.0.1:' + available); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(output, new RegExp('127\\.0\\.0\\.1:' + available));

    const base = 'http://127.0.0.1:' + available;
    const toWriter = (url, options) => fetch(base + new URL(url).pathname, options);
    const post = (url, payload, headers = {}) => fetch(base + url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload)
    });
    const archiveHeader = { 'x-gad-archive': '1' };
    let onMessage;
    const unusedEvent = { addListener() {} };
    vm.runInNewContext(readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8'), {
      chrome: {
        action: { onClicked: unusedEvent },
        runtime: { onStartup: unusedEvent, onInstalled: unusedEvent, onMessage: { addListener(fn) { onMessage = fn; } } }
      },
      fetch: toWriter, AbortSignal
    });

    const ids = ['mock-selected', 'mock-not-selected', 'mock-incomplete', 'mock-outside', 'mock-named', 'mock-undated'];
    const titles = [
      'GAD｜合成课堂｜2026-11-18 09-00｜A7K2Q9-01',
      'GAD｜合成课堂｜2026-11-18 09-00｜A7K2Q9-01',
      'GAD｜合成课堂｜2026-11-18 11-00｜A7K2Q9-02',
      'GAD｜合成课堂｜2026-11-17 09-00｜A7K2Q9-01',
      '合成手机会话',
      '合成手机会话'
    ];
    const anchors = ids.map((id, index) => Object.assign(new Element('a'), {
      href: 'https://chatgpt.com/c/' + id, textContent: titles[index]
    }));
    const requestedSessions = [];
    const requestedAttachments = [];
    const attachmentReceipts = [];
    const listedAttachments = [];
    let downloadLate = false;
    const routed = [];
    const context = vm.createContext({
      document: {
        location: { href: 'https://chatgpt.com/' },
        createElement: (tag) => new Element(tag),
        querySelectorAll: (selector) => selector === 'a[href*="/c/"]' ? anchors : []
      },
      chrome: { runtime: { id: 'a'.repeat(32), sendMessage(message, reply) {
        routed.push(message);
        onMessage(message, {}, (response) => {
          if (message.action === 'writeAttachment') attachmentReceipts.push(response);
          reply(response);
        });
      } } },
      GadChatAttachments: {
        collect: (message) => message.files || [],
        async listConversation(id) {
          listedAttachments.push(id);
          return [{ messageId: 'message-live', files: [{ id: 'file-live', name: 'live notes.txt', size: 3 }] }];
        },
        async getBytes(file, options) {
          assert.equal(options.conversationId, file.id === 'file-live' ? 'mock-live' : 'mock-selected');
          requestedAttachments.push(file.id);
          if (file.id === 'file-late' && !downloadLate) throw new Error('模拟下载超时');
          return new Uint8Array(file.id === 'file-original' ? [37, 80, 68, 70] : [65, 66, 67]);
        },
        toBase64: (bytes) => Buffer.from(bytes).toString('base64')
      },
      fetch: async (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://example.invalid');
        if (parsed.pathname === '/api/auth/session') return Response.json({ accessToken: 'mock-token' });
        const found = /^\/backend-api\/conversation\/(.+)$/.exec(parsed.pathname);
        const id = found?.[1];
        assert.ok(ids.includes(id));
        requestedSessions.push(id);
        return Response.json(makePayload(id));
      },
      Date, URL, TextEncoder,
      setTimeout: (fn) => setTimeout(fn, 5)
    });
    vm.runInContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), context);
    const controller = context.GadArchive.mountSection(null, { origin: 'https://example.invalid' });
    const { section, state } = controller;
    const [start, end] = elements(section, (node) => node.type === 'date');
    const button = (prefix) => elements(section, (node) => node.tagName === 'button' && node.textContent.startsWith(prefix))[0];
    const rowCheck = (id) => elements(section, (node) => node.id === 'gad-archive-select-' + id)[0];
    const click = async (target) => { assert.equal(target.disabled, false); await target.onclick(); };
    const check = (id, checked = true) => {
      const checkbox = rowCheck(id);
      assert.equal(checkbox.disabled, false);
      checkbox.checked = checked;
      checkbox.onchange();
    };
    const status = () => elements(section, (node) => node.attributes.role === 'status')[0].textContent;

    start.value = end.value = '2026-11-18';
    await click(button('预览会话'));
    assert.deepEqual(Array.from(state.records, (record) => record.id), ['mock-named', 'mock-incomplete', 'mock-selected', 'mock-not-selected']);
    assert.deepEqual(requestedSessions, ['mock-named', 'mock-undated']);
    assert.deepEqual(requestedAttachments, []);
    assert.equal(state.records.find((record) => record.id === 'mock-named').time, '15:00');
    assert.deepEqual(elements(section, (node) => node.tagName === 'a').map((link) => link.href), [
      anchors[4].href, anchors[2].href, anchors[0].href, anchors[1].href
    ]);
    requestedSessions.length = 0;
    assert.equal(button('保存选中会话').disabled, true);
    check('mock-selected');
    check('mock-incomplete');
    const includeUnknown = elements(section, (node) => node.className === 'arcCheck')[0].children[0];
    includeUnknown.checked = true;
    includeUnknown.onchange();
    assert.equal(rowCheck('mock-selected').checked, true);
    assert.equal(rowCheck('mock-undated').checked, false);
    check('mock-undated');
    includeUnknown.checked = false;
    includeUnknown.onchange();
    assert.equal(rowCheck('mock-undated'), undefined);
    await click(button('选择保存文件夹'));
    assert.match(status(), /已取消/);
    assert.equal(state.target, null);
    assert.equal(button('保存 2').disabled, true);
    assert.deepEqual(readdirSync(selectedFolder), []);
    assert.deepEqual(requestedSessions, []);
    assert.equal(routed.some((message) => message.action === 'writeFile'), false);
    assert.deepEqual(requestedAttachments, []);

    const original = '2026-11-18 周三 09-00.md';
    const blocked = 'blocked-synthetic.md';
    writeFileSync(path.join(selectedFolder, original), '# 人工原件\n', 'utf8');
    writeFileSync(path.join(selectedFolder, blocked), '# 其他原件\n', 'utf8');
    writeFileSync(path.join(automaticFolder, '独立目录已有同一会话.md'), '- 会话 ID：mock-selected\n', 'utf8');
    writeFileSync(pickerResult, JSON.stringify(selectedFolder), 'utf8');
    await click(button('选择保存文件夹'));
    assert.equal(state.target.folder, selectedFolder);
    assert.equal(requestedSessions.length, 0);
    assert.equal(elements(section, (node) => node.textContent === '保存到 ' + selectedFolder).length, 1);

    await click(button('保存 2'));
    assert.deepEqual(requestedSessions, ['mock-incomplete', 'mock-selected']);
    assert.deepEqual(requestedAttachments, ['file-original', 'file-late']);
    const exported = '2026-11-18 周三 09-00 (2).md';
    const rootMarkdown = () => readdirSync(selectedFolder).filter((name) => name.endsWith('.md')).sort();
    assert.deepEqual(rootMarkdown(), [blocked, exported, original].sort());
    const firstExport = readFileSync(path.join(selectedFolder, exported), 'utf8');
    assert.match(firstExport, /合成课堂记录 mock-selected/);
    assert.match(firstExport, /\*\*上传附件\*\*/);
    assert.match(firstExport, /补回\.txt（未保存：模拟下载超时）/);
    const href = /^- \[.+\]\((.+)\)$/m.exec(firstExport)?.[1];
    assert.ok(href);
    assert.equal(decodeURIComponent(href), attachmentReceipts[0].relativePath.replaceAll('\\', '/'));
    assert.deepEqual([...readFileSync(path.join(selectedFolder, decodeURIComponent(href)))], [37, 80, 68, 70]);
    assert.equal(readFileSync(path.join(selectedFolder, original), 'utf8'), '# 人工原件\n');
    assert.equal(readFileSync(path.join(selectedFolder, blocked), 'utf8'), '# 其他原件\n');
    assert.equal(rowCheck('mock-selected').checked, true);
    assert.equal(rowCheck('mock-incomplete').checked, true);
    assert.match(status(), /已保存 1 个 Markdown/);
    assert.match(status(), /未保存/);
    assert.match(status(), /1 个已有 Markdown 文件无法核对/);
    assert.deepEqual(readdirSync(automaticFolder), ['独立目录已有同一会话.md']);
    assert.equal((await (await fetch(base + '/ping')).json()).rootDir, automaticFolder);

    check('mock-incomplete', false);
    downloadLate = true;
    await click(button('保存 1'));
    assert.match(status(), /已在该文件夹归档/);
    assert.match(status(), /已有会话补回的原件路径/);
    assert.ok(status().includes(attachmentReceipts[2].relativePath));
    assert.deepEqual(requestedSessions, ['mock-incomplete', 'mock-selected', 'mock-selected']);
    assert.deepEqual(requestedAttachments, ['file-original', 'file-late', 'file-original', 'file-late']);
    assert.equal(attachmentReceipts[1].duplicate, true);
    assert.deepEqual([...readFileSync(path.join(selectedFolder, attachmentReceipts[2].relativePath))], [65, 66, 67]);
    assert.equal(readFileSync(path.join(selectedFolder, exported), 'utf8'), firstExport);
    assert.equal(rowCheck('mock-selected').checked, false);
    assert.deepEqual(rootMarkdown(), [blocked, exported, original].sort());

    check('mock-incomplete');
    const allowIncomplete = elements(section, (node) => node.className === 'arcCheck')[1].children[0];
    allowIncomplete.checked = true;
    await click(button('保存 1'));
    const incompleteName = '2026-11-18 周三 11-00.md';
    assert.match(readFileSync(path.join(selectedFolder, incompleteName), 'utf8'), /内容不完整/);
    assert.equal(rowCheck('mock-incomplete').checked, false);

    const token = state.target.token;
    const badWrite = { token, file: { name: '../外部.md', text: '- 会话 ID：mock-outside\n' } };
    assert.equal((await post('/archive/write-file', badWrite, archiveHeader)).status, 400);
    assert.equal((await post('/archive/read-folder', { token })).status, 403);
    assert.equal((await post('/archive/read-folder', { token }, { ...archiveHeader, origin: 'https://example.invalid' })).status, 403);
    const safeWrite = { token, file: { name: '并发写入.md', text: '- 会话 ID：mock-concurrent\n' } };
    const concurrent = await Promise.all([0, 1].map(async () =>
      (await post('/archive/write-file', safeWrite, archiveHeader)).json()));
    assert.equal(concurrent.filter((result) => result.ok && result.duplicate).length, 1);
    assert.equal(concurrent.filter((result) => result.ok && !result.duplicate).length, 1);

    check('mock-not-selected');
    state.target.token = 'expired';
    await click(button('保存 1'));
    assert.equal(state.target, null);
    assert.equal(rowCheck('mock-not-selected').checked, true);
    assert.match(status(), /重新选择文件夹/);
    await click(button('选择保存文件夹'));
    assert.equal(button('保存 1').disabled, false);
    start.value = '2026-11-19';
    start.oninput();
    assert.equal(state.records.length, 0);
    assert.equal(button('保存选中会话').disabled, true);
    assert.equal(routed.some((message) => message.type === 'archiveDownload'), false);
    assert.deepEqual(requestedSessions, ['mock-incomplete', 'mock-selected', 'mock-selected', 'mock-incomplete']);

    let activeUrl = 'https://chatgpt.com/g/course/project';
    const liveStatus = [];
    const live = context.GadArchive.createLiveAttachmentArchive({
      currentUrl: () => activeUrl,
      enabled: () => true,
      destination: () => ({ course: '实时课', subDir: '原始录音' }),
      onStatus: (value) => liveStatus.push(value)
    });
    await live.observe({ url: activeUrl, running: false, state: 'off' });
    await live.observe({ url: activeUrl, running: true, state: 'recording' });
    activeUrl = 'https://chatgpt.com/g/course/c/local-mock-live';
    await live.observe({ url: activeUrl, running: true, state: 'recording' });
    assert.deepEqual(listedAttachments, []);
    activeUrl = 'https://chatgpt.com/g/course/c/mock-live';
    await live.observe({ url: activeUrl, running: true, state: 'recording' });
    await live.observe({ url: activeUrl, running: true, state: 'finalizing' });
    assert.deepEqual(listedAttachments, ['mock-live']);
    const liveReceipt = attachmentReceipts.at(-1);
    const liveFolder = path.join(automaticFolder, '实时课', '原始录音');
    assert.deepEqual([...readFileSync(path.join(liveFolder, liveReceipt.relativePath))], [65, 66, 67]);
    assert.match(readFileSync(path.join(liveFolder, '附件-会话-mock-live.md'), 'utf8'), /live%20notes\.txt/);
    assert.match(liveStatus.at(-1), /已归档 ChatGPT 上传原件 1 个/);
  } finally {
    if (writer) { writer.kill(); await writerExit; }
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^gad-extension-archive-test-/);
    rmSync(root, { recursive: true, force: true });
  }
});

test('live attachments require active recording and retain the original course through a bounded retry', async () => {
  const statuses = [];
  const requested = [];
  const listed = [];
  const writes = [];
  const scheduled = [];
  let time = 1700000000000;
  let enabled = false;
  let course = 'Original';
  let current = 'https://chatgpt.com/c/recording';
  let startList;
  let resolveFirstList;
  const firstList = new Promise((resolve) => { resolveFirstList = resolve; });
  const firstHasStarted = new Promise((resolve) => { startList = resolve; });
  const rows = [{ messageId: 'message', files: [{ id: 'file-retry', name: 'shared document.txt', size: 2 }] }];
  const context = vm.createContext({
    URL,
    GadChatAttachments: {
      async listConversation(id) {
        listed.push(id);
        if (listed.length === 1) { startList(); return firstList; }
        return rows;
      },
      async getBytes(file, { conversationId }) {
        requested.push([file.id, conversationId]);
        if (requested.length === 1) throw Error('暂时无法下载');
        return new Uint8Array([79, 75]);
      },
      toBase64: (bytes) => Buffer.from(bytes).toString('base64')
    },
    chrome: { runtime: { sendMessage(message, reply) {
      writes.push(message);
      reply({ ok: true, relativePath: '../课件/shared document.txt', duplicate: true });
    } } }
  });
  vm.runInContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), context);
  const live = context.GadArchive.createLiveAttachmentArchive({
    currentUrl: () => current, enabled: () => enabled,
    destination: () => ({ course, subDir: 'Saved' }), onStatus: (value) => statuses.push(value),
    now: () => time, schedule: (callback, delay) => scheduled.push({ callback, delay })
  });
  const status = (running, state) => ({ url: current, running, state });
  await live.observe(status(true, 'recording'));
  enabled = true;
  await live.observe(status(false, 'off'));
  live.observeSave({ url: current, course: 'Original', sessionStart: time, at: time });
  assert.deepEqual(listed, []);

  const pending = live.observe(status(true, 'recording'));
  await firstHasStarted;
  const duplicate = live.observe(status(true, 'finalizing'));
  course = 'Changed';
  resolveFirstList(rows);
  await Promise.all([pending, duplicate]);
  assert.deepEqual(listed, ['recording']);
  assert.equal(writes.length, 0);
  assert.equal(scheduled.length, 1);
  assert.match(statuses.at(-1), /稍后自动重试/);
  const retry = scheduled.shift();
  time += retry.delay;
  await retry.callback();
  assert.deepEqual(requested, [['file-retry', 'recording'], ['file-retry', 'recording']]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload.course, 'Original');
  assert.equal(writes[0].payload.expectedSize, 2);
  assert.match(statuses.at(-1), /已归档 ChatGPT 上传原件 1 个/);
  await live.observe(status(true, 'recording'));
  assert.deepEqual(listed, ['recording', 'recording']);
  current = 'https://chatgpt.com/c/private';
  await live.observe(status(false, 'off'));
  live.observeSave({ url: current, course: 'Changed', sessionStart: time, at: time });
  assert.deepEqual(listed, ['recording', 'recording']);
});

test('live attachments abandon the request when the tab changes conversation while listing', async () => {
  let url = 'https://chatgpt.com/c/recording';
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const listCalls = [];
  const context = vm.createContext({
    URL,
    GadChatAttachments: {
      async listConversation(id) { listCalls.push(id); return response; },
      getBytes() { assert.fail('must not fetch after the tab switches conversation'); }
    }
  });
  vm.runInNewContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), context);
  const live = context.GadArchive.createLiveAttachmentArchive({
    currentUrl: () => url, enabled: () => true, destination: () => ({ course: 'Class' }),
    onStatus() {}, schedule: () => assert.fail('must not schedule a retry after switching')
  });
  const running = live.observe({ url, running: true, state: 'recording' });
  url = 'https://chatgpt.com/c/private';
  await live.observe({ url, running: false, state: 'off' });
  release([{ messageId: 'message', files: [{ id: 'file-private', name: 'private.txt' }] }]);
  await running;
  assert.deepEqual(listCalls, ['recording']);
});

test('switching away and later browsing back does not revive a stopped attachment retry', async () => {
  let url = 'https://chatgpt.com/c/recording';
  const scheduled = [];
  const calls = [];
  const context = vm.createContext({
    URL,
    GadChatAttachments: {
      async listConversation(id) {
        calls.push(id);
        throw Error('暂时读取失败');
      }
    }
  });
  vm.runInNewContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), context);
  const live = context.GadArchive.createLiveAttachmentArchive({
    currentUrl: () => url, enabled: () => true, destination: () => ({ course: 'Class' }),
    onStatus() {}, schedule: (callback) => scheduled.push(callback)
  });
  await live.observe({ url, running: true, state: 'recording' });
  assert.equal(scheduled.length, 1);
  url = 'https://chatgpt.com/c/private';
  await live.observe({ url, running: false, state: 'off' });
  url = 'https://chatgpt.com/c/recording';
  await live.observe({ url, running: false, state: 'off' });
  await scheduled.shift()();
  assert.deepEqual(calls, ['recording']);
});

test('new-format Markdown retains a file-only user turn from the current branch', () => {
  const context = vm.createContext({
    URL,
    GadChatAttachments: { collect: (message) => message.files || [] }
  });
  vm.runInNewContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), context);
  const { normalizeConversationPayload, renderMarkdown } = context.GadArchive;
  const payload = makePayload('mock-selected');
  payload.mapping.otherBranch = {
    parent: 'user',
    message: { author: { role: 'user' }, files: [{ id: 'excluded', name: 'another branch.txt' }] }
  };
  const conversation = normalizeConversationPayload(payload, 'mock-selected');
  assert.equal(conversation.messages.length, 3);
  assert.equal(conversation.messages[1].text, '');
  conversation.messages[1].attachmentResults = [
    { name: '课堂 (1).pdf', link: 'attachments/lecture%20%281%29.pdf' },
    { name: '补回.txt', error: '原件已过期' }
  ];
  const markdown = renderMarkdown({ id: 'mock-selected', title: '课' }, conversation);
  assert.match(markdown, /\*\*上传附件\*\*/);
  assert.match(markdown, /课堂 \(1\)\.pdf\]\(attachments\/lecture%20%281%29\.pdf\)/);
  assert.match(markdown, /补回\.txt（未保存：原件已过期）/);
  assert.match(markdown, /合成回答/);
  assert.doesNotMatch(markdown, /another branch/);
});

test('scrapeVisibleConversation extracts new [data-response-body] ChatGPT DOM without MarkdownRoot', () => {
  class FakeDomNode {
    constructor(tagName, attrs, innerText, children = []) {
      this.tagName = tagName;
      this.attrs = { ...attrs };
      this.innerText = innerText;
      this.children = children;
      this.parentElement = null;
      for (const c of this.children) c.parentElement = this;
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    closest() { return null; }
    matches(sel) {
      const cls = String(this.attrs.class || '').split(/\s+/).filter(Boolean);
      if (sel === '[class~="group/user-message"]') return cls.includes('group/user-message');
      if (sel === '[data-response-body]') return Object.prototype.hasOwnProperty.call(this.attrs, 'data-response-body');
      if (sel === '.sr-only') return cls.includes('sr-only');
      if (sel === '[data-conversation-role]') return Object.prototype.hasOwnProperty.call(this.attrs, 'data-conversation-role');
      if (sel === '[data-markdown-copy="exclude"]') return this.attrs['data-markdown-copy'] === 'exclude';
      if (sel === 'button') return this.tagName === 'BUTTON';
      if (sel === '[role="button"]') return this.attrs.role === 'button';
      if (sel === 'svg') return this.tagName === 'svg';
      return false;
    }
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (parts.some((p) => c.matches(p))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    }
    cloneNode() {
      const copy = new FakeDomNode(this.tagName, this.attrs, this.innerText, this.children.map((c) => c.cloneNode(true)));
      Object.defineProperty(copy, 'innerText', {
        get: () => copy.children.length
          ? copy.children.map((c) => c.innerText).filter(Boolean).join('\n')
          : this.innerText
      });
      return copy;
    }
  }
  const u1 = new FakeDomNode('DIV', { class: 'group/user-message' }, 'Erste Frage');
  const a1 = new FakeDomNode('DIV', { 'data-response-body': 'm1' }, '第一个回答');
  const u2 = new FakeDomNode('DIV', { class: 'group/user-message' }, 'Zweite Frage');
  const a2 = new FakeDomNode('DIV', { 'data-response-body': 'm2' }, '第二个回答');
  const ordered = [u1, a1, u2, a2];
  for (const n of ordered) {
    n.compareDocumentPosition = (other) => (ordered.indexOf(n) < ordered.indexOf(other) ? 4 : 2);
  }
  const fakeDoc = {
    title: '新架构测试 - ChatGPT',
    location: { href: 'https://chatgpt.com/c/mock-new-dom-conv' },
    querySelectorAll(sel) {
      return ordered.filter((n) => n.matches(sel));
    }
  };
  const sandbox = { document: fakeDoc, location: fakeDoc.location, console };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(new URL('../../extension/archive-import.js', import.meta.url), 'utf8'), sandbox);
  const scraped = sandbox.GadArchive.scrapeVisibleConversation(fakeDoc);
  assert.deepEqual(
    Array.from(scraped.messages, (m) => ({ role: m.role, text: m.text })),
    [
      { role: 'user', text: 'Erste Frage' },
      { role: 'assistant', text: '第一个回答' },
      { role: 'user', text: 'Zweite Frage' },
      { role: 'assistant', text: '第二个回答' }
    ]
  );
});
