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
  return {
    current_node: 'assistant',
    is_complete: id !== 'mock-incomplete',
    message_count: 2,
    mapping: {
      user: { parent: null, message: message('user', firstMessage) },
      assistant: { parent: 'user', message: message('assistant', '合成回答') }
    }
  };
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
    const routed = [];
    const context = vm.createContext({
      document: {
        location: { href: 'https://chatgpt.com/' },
        createElement: (tag) => new Element(tag),
        querySelectorAll: (selector) => selector === 'a[href*="/c/"]' ? anchors : []
      },
      chrome: { runtime: { id: 'a'.repeat(32), sendMessage(message, reply) {
        routed.push(message);
        onMessage(message, {}, reply);
      } } },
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
    const exported = '2026-11-18 周三 09-00 (2).md';
    assert.deepEqual(readdirSync(selectedFolder).sort(), [blocked, exported, original].sort());
    assert.match(readFileSync(path.join(selectedFolder, exported), 'utf8'), /合成课堂记录 mock-selected/);
    assert.equal(readFileSync(path.join(selectedFolder, original), 'utf8'), '# 人工原件\n');
    assert.equal(readFileSync(path.join(selectedFolder, blocked), 'utf8'), '# 其他原件\n');
    assert.equal(rowCheck('mock-selected').checked, false);
    assert.equal(rowCheck('mock-incomplete').checked, true);
    assert.match(status(), /已保存 1 个 Markdown/);
    assert.match(status(), /未保存/);
    assert.match(status(), /1 个已有 Markdown 文件无法核对/);
    assert.deepEqual(readdirSync(automaticFolder), ['独立目录已有同一会话.md']);
    assert.equal((await (await fetch(base + '/ping')).json()).rootDir, automaticFolder);

    check('mock-incomplete', false);
    check('mock-selected');
    await click(button('保存 1'));
    assert.match(status(), /已在该文件夹归档/);
    assert.deepEqual(requestedSessions, ['mock-incomplete', 'mock-selected']);
    assert.equal(rowCheck('mock-selected').checked, false);
    assert.equal(readdirSync(selectedFolder).length, 3);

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
    assert.deepEqual(requestedSessions, ['mock-incomplete', 'mock-selected', 'mock-incomplete']);
  } finally {
    if (writer) { writer.kill(); await writerExit; }
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^gad-extension-archive-test-/);
    rmSync(root, { recursive: true, force: true });
  }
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
