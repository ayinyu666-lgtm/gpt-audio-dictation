import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/panel.js', import.meta.url), 'utf8');

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.className = '';
    this.classList = {
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(' ').filter(Boolean));
        if (enabled) names.add(name);
        else names.delete(name);
        this.className = [...names].join(' ');
      }
    };
  }
  get options() { return this.children; }
  get lastChild() { return this.children.at(-1); }
  append(...items) {
    for (const item of items) item.parent = this;
    this.children.push(...items);
  }
  appendChild(item) { this.append(item); return item; }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  attachShadow() { return (this.shadowRoot = new Element('shadow')); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener() {}
  getRootNode() { return this.parent?.getRootNode() || this; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }
}

async function setup(hostname, uiLanguage = 'zh-CN') {
  const body = new Element('body');
  const events = [];
  const commands = [];
  const window = new EventTarget();
  window.postMessage = (data) => commands.push(data);
  window.__gadGeminiSessionPrompt = () => 'Gemini prompt';
  window.__gadStartAppAudio = () => events.push('app picker');
  for (const name of ['gad:choose-audio', 'gad:refresh-mics']) {
    window.addEventListener(name, () => events.push(name));
  }
  vm.runInNewContext(code, {
    window, Event, location: { hostname, origin: 'https://' + hostname },
    document: { createElement: (tag) => new Element(tag), body },
    localStorage: { getItem: () => JSON.stringify({ uiLanguage }), setItem() {} },
    setInterval() {}, setTimeout() {}, console
  });
  await new Promise((resolve) => setImmediate(resolve));
  commands.length = 0;
  const shadow = body.children[0].shadowRoot;
  return {
    events, commands,
    find: (predicate) => shadow.find(predicate),
    byClass: (name) => shadow.find((node) => node.className.split(' ').includes(name)),
    button: (text) => shadow.find((node) => node.tagName === 'button' && node.textContent === text),
    status: (payload) => window.dispatchEvent(new MessageEvent('message', {
      data: { __gad: true, dir: 'ui', type: 'status', payload }
    }))
  };
}

for (const hostname of ['chatgpt.com', 'gemini.google.com']) {
  test(`${hostname} renders sources and sends audio controls`, async () => {
    const panel = await setup(hostname);
    panel.status({});
    const mode = panel.find((node) => node.id === 'gad-audio-mode');
    const start = panel.byClass('audioStatus').parent.children.find((node) => node.className === 'row').children[0];
    const miniToggle = panel.byClass('minirow').lastChild;
    assert.deepEqual(mode.options.map((option) => option.value), ['mic', 'system', 'tab', 'app']);
    assert.equal(start.disabled, true);
    assert.equal(miniToggle.disabled, true);

    panel.status({ sharedAudio: { mode: 'mic', ready: true, label: 'USB mic', devices: [{ deviceId: 'usb', label: 'USB mic' }] } });
    const device = panel.find((node) => node['aria-label'] === '麦克风');
    assert.deepEqual(device.options.map((option) => option.value), ['', 'usb']);
    assert.equal(panel.byClass('miniSource').textContent, 'USB mic');
    panel.button('刷新麦克风').onclick();
    assert.deepEqual(panel.events, ['gad:refresh-mics']);
    device.value = 'usb';
    device.onchange();
    assert.equal(panel.commands.at(-1).type, 'setMicDevice');
    assert.equal(panel.commands.at(-1).payload.deviceId, 'usb');

    mode.value = 'tab';
    mode.onchange();
    assert.equal(panel.commands.at(-1).type, 'setAudioMode');
    assert.equal(panel.commands.at(-1).payload.mode, 'tab');
    panel.status({ sharedAudio: { mode: 'tab', ready: false } });
    const numCommands = panel.commands.length;
    start.onclick();
    miniToggle.onclick();
    assert.equal(panel.commands.length, numCommands);
    assert.equal(panel.byClass('audioStatus').textContent.includes('共享该标签页'), true);
    panel.button('选择').onclick({ isTrusted: true });
    assert.equal(panel.events.at(-1), 'gad:choose-audio');

    panel.status({ sharedAudio: { mode: 'tab', ready: false, selecting: true } });
    assert.equal(mode.disabled, true);
    panel.button('取消').onclick();
    assert.equal(panel.commands.at(-1).type, 'releaseSharedAudio');
    panel.status({ sharedAudio: { mode: 'tab', ready: true, shared: true, label: 'Lecture' } });
    assert.equal(start.disabled, false);
    assert.equal(miniToggle.disabled, false);
    panel.button('重选').onclick({ isTrusted: true });
    assert.equal(panel.events.at(-1), 'gad:choose-audio');
    miniToggle.onclick();
    assert.equal(panel.commands.at(-1).type, 'start');

    panel.status({ running: true, sharedAudio: { mode: 'tab', ready: false, message: '标签页共享已断开' } });
    assert.equal(mode.disabled, true);
    assert.equal(start.disabled, true);
    assert.equal(miniToggle.disabled, false);
    assert.match(panel.byClass('miniSource').title, /标签页共享已断开/);
    miniToggle.onclick();
    assert.equal(panel.commands.at(-1).type, 'stop');
    assert.equal(panel.byClass('meter').parent.parent.parent.tagName, 'details');
    assert.equal(panel.byClass('minimeter'), undefined);
  });
}

test('Windows app launch uses only the trusted click and mini controls are localized', async () => {
  const panel = await setup('chatgpt.com', 'de-DE');
  panel.status({ sharedAudio: { mode: 'app', ready: false } });
  const choose = panel.button('Auswählen');
  assert.ok(choose);
  choose.onclick({ isTrusted: false });
  assert.deepEqual(panel.events, []);
  choose.onclick({ isTrusted: true });
  assert.deepEqual(panel.events, ['app picker']);
  const miniToggle = panel.byClass('minirow').lastChild;
  assert.equal(miniToggle.textContent, 'Start');
  panel.status({ running: true, sharedAudio: { mode: 'app', ready: true, label: 'Music Player' } });
  assert.equal(choose.disabled, true);
  choose.onclick({ isTrusted: true });
  assert.deepEqual(panel.events, ['app picker']);
  assert.equal(miniToggle.textContent, 'Stopp');
});
