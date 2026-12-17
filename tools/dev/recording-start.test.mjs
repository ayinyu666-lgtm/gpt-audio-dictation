import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const hook = readFileSync(new URL('../../extension/page-hook.js', import.meta.url), 'utf8');

function mockPage({
  inputMode,
  inputReady = true,
  inputDevice = '',
  waitForPermission = false,
  waitForAudioContext = false,
  pathname = '/c/recording-test',
  sendPrompt = false,
  promotePrompt = true,
  reportNavigation = false,
  startsHidden = false,
  duplicateHiddenMic = false,
  transcriptDom = null,
  nativeTranscribe = false,
  localStorage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} }
} = {}) {
  let time = 100000;
  let timerId = 0;
  const timers = new Map();
  const saves = [];
  const location = new URL(pathname, 'https://fixture.invalid');
  let receiveMessage;
  let receiveClick;
  let routeChanged;
  let ui = 'idle';
  let starts = 0;
  let cancellations = 0;
  let sends = 0;
  let samples = 0;
  let resumes = 0;
  let pageError;
  let generating = false;
  let micDisabled = false;
  let sendDisabled = false;
  const stream = {};
  const permission = Promise.withResolvers();
  const audioContextReady = Promise.withResolvers();
  const composer = { innerText: '', focus() {} };
  const capture = {
    get disabled() { return micDisabled; },
    getAttribute: () => null,
    click() {
      starts += 1;
      const clickedPath = location.pathname;
      ui = 'starting';
      navigator.mediaDevices.getUserMedia({ audio: true }).then(
        (received) => {
          assert.strictEqual(received, stream);
          if (location.pathname === clickedPath) ui = 'recording';
        },
        (error) => {
          if (location.pathname === clickedPath) ui = 'idle';
          pageError = error;
        }
      );
    }
  };
  const hiddenMic = { getClientRects: () => [], click() { throw Error('Clicked hidden microphone'); } };
  const cancel = { getAttribute: () => null, click() { cancellations += 1; ui = 'idle'; } };
  const send = {
    get disabled() { return sendDisabled; },
    getAttribute: () => null,
    click() {
      sends += 1;
      if (transcriptDom) {
        composer.innerText = '';
        ui = 'idle';
      }
      if (!sendPrompt) return;
      composer.innerText = '';
      generating = true;
      micDisabled = true;
      if (promotePrompt) navigate(typeof promotePrompt === 'string' ? promotePrompt : '/c/prompt-created-chat');
    }
  };
  const nativeInputs = [];
  let sharedInputs = 0;
  const navigator = {
    mediaDevices: {
      getUserMedia: constraints => {
        nativeInputs.push(constraints);
        return waitForPermission && starts === 1 ? permission.promise : Promise.resolve(stream);
      }
    }
  };
  const document = {
    visibilityState: startsHidden ? 'hidden' : 'visible',
    body: { innerText: '' },
    addEventListener(type, callback) {
      assert.equal(type, 'click');
      receiveClick = callback;
    },
    execCommand(command, _showUi, text) {
      if (command === 'insertText') composer.innerText = text;
      else if (command === 'delete') composer.innerText = '';
      return true;
    },
    querySelector(selector) {
      if (selector.includes('contenteditable')) return composer;
      if (selector === 'button[aria-label="听写"]' && ui === 'idle') return duplicateHiddenMic ? hiddenMic : capture;
      if (selector === 'button[aria-label="正在启动听写；点击可取消"]' && ui === 'starting') return cancel;
      if (selector === 'button[aria-label="停止听写"]' && ui === 'recording') return cancel;
      if (selector === 'button[aria-label="转录并发送"]' && nativeTranscribe && ui === 'recording') return send;
      if (selector === '[data-testid="send-button"]') return send;
      if (selector === 'button[aria-label="停止"]' && generating) return cancel;
      return null;
    },
    querySelectorAll(selector) {
      if (duplicateHiddenMic && selector === 'button[aria-label="听写"]') return [hiddenMic, capture];
      if (selector.startsWith('a[href="/"')) {
        return [{ click() { document.body.innerText = ''; navigate('/'); } }];
      }
      return transcriptDom?.query(selector) || [];
    }
  };
  const window = {
    __gadCreateAudioSource: inputMode ? () => ({
      status: () => ({ mode: inputMode, ready: inputReady, shared: inputReady && inputMode !== 'mic', deviceId: inputDevice }),
      createInput: () => { sharedInputs++; return stream; },
      refreshMics() {}, watchMic() {}, release() {}
    }) : undefined,
    addEventListener(type, callback) {
      if (inputMode && type !== 'message') return;
      assert.equal(type, 'message');
      receiveMessage = callback;
    },
    postMessage(event) { if (event.type === 'save') saves.push(event.payload); },
    navigation: reportNavigation ? {
      addEventListener(type, callback) {
        assert.equal(type, 'currententrychange');
        routeChanged = callback;
      }
    } : undefined,
    AudioContext: class {
      sampleRate = 48000;
      resume() {
        resumes += 1;
        return waitForAudioContext ? audioContextReady.promise : Promise.resolve();
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() {
        return {
          disconnect() {},
          getFloatTimeDomainData(buffer) { samples += 1; buffer.fill(nativeTranscribe ? 0.08 : 0.01); }
        };
      }
    }
  };
  const schedule = (callback, delay, interval = 0) => {
    const id = ++timerId;
    timers.set(id, { callback, at: time + delay, interval });
    return id;
  };
  const clear = (id) => timers.delete(id);
  runInNewContext(hook, {
    window, document, navigator, location, localStorage, URL,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    getComputedStyle: (node) => ({ display: node.getAttribute('style') === 'display:none' ? 'none' : 'block' }),
    Date: class extends Date { static now() { return time; } },
    setTimeout: schedule,
    setInterval: (callback, delay) => schedule(callback, delay, delay),
    clearTimeout: clear,
    clearInterval: clear
  });
  const command = (type, payload) => receiveMessage({ data: { __gad: true, dir: 'main', type, payload } });
  command('config', { autoInjectPrompt: sendPrompt, saveEnabled: false });

  function navigate(path, { keepComposer = false, navigationType = 'push', trustedLink = false } = {}) {
    if (trustedLink) {
      const link = new URL(path, location.href);
      receiveClick?.({ isTrusted: true, button: 0, target: { closest: () => link } });
    }
    location.href = new URL(path, location.href).href;
    if (!keepComposer) {
      ui = 'idle';
      composer.innerText = '';
    }
    routeChanged?.({ navigationType });
  }

  return {
    command,
    state: window.__gadMain,
    saves,
    navigate,
    permission,
    stream,
    nativeInputs,
    sharedInputs: () => sharedInputs,
    pageError: () => pageError,
    resumeCount: () => resumes,
    snapshot: () => window.__gadMain.api.snapshot(),
    counts: () => ({ starts, cancellations, sends, samples }),
    enableDictation() { micDisabled = false; },
    disableSend() { sendDisabled = true; },
    finishTurn(text = 'speech transcription') { ui = 'idle'; composer.innerText = text; },
    limitReached() { document.body.innerText = '此对话已达到上限'; },
    async advanceBy(ms) {
      const until = time + ms;
      await new Promise(setImmediate);
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        const [id, timer] = next;
        time = timer.at;
        if (timer.interval) timer.at += timer.interval;
        else timers.delete(id);
        timer.callback();
        await new Promise(setImmediate);
      }
      time = until;
    }
  };
}

test('all non-microphone modes feed dictation without calling the real microphone', async () => {
  for (const inputMode of ['app', 'system', 'tab']) {
    const page = mockPage({ inputMode });
    page.command('start');
    await page.advanceBy(1000);
    assert.equal(page.snapshot().state, 'recording');
    assert.equal(page.sharedInputs(), 1);
    assert.equal(page.nativeInputs.length, 0);
    const missing = mockPage({ inputMode, inputReady: false });
    missing.command('config', { autoStart: true, autoStartPreferenceSet: true });
    missing.command('start');
    await missing.advanceBy(6000);
    assert.equal(missing.snapshot().running, false);
    assert.equal(missing.nativeInputs.length, 0);
    assert.equal(missing.counts().starts, 0);
  }
});

test('an explicit microphone uses the exact device and retains the native recording path', async () => {
  const page = mockPage({ inputMode: 'mic', inputDevice: 'usb' });
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.nativeInputs[0].audio.deviceId.exact, 'usb');
  assert.equal(page.sharedInputs(), 0);
});

test('manual Start drives native dictation before the watchdog and samples the stream', async () => {
  const page = mockPage();
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.snapshot().segmentIndex, 1);
  assert.equal(page.counts().starts, 1);
  assert.equal(page.resumeCount(), 1);
  assert.ok(page.counts().samples > 0);
  assert.equal(page.counts().cancellations, 0);
  assert.equal(page.counts().sends, 0);
});

test('pending permission and Web Audio resume do not block native recording startup', async () => {
  const page = mockPage({ waitForPermission: true, waitForAudioContext: true });
  page.command('start');
  await page.advanceBy(7000);
  assert.deepEqual(page.counts(), { starts: 1, cancellations: 0, sends: 0, samples: 0 });
  assert.equal(page.snapshot().micStarting, true);
  assert.equal(page.snapshot().segmentIndex, 0);
  assert.notEqual(page.snapshot().state, 'recording');

  page.permission.resolve(page.stream);
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.snapshot().micReady, true);
  assert.equal(page.snapshot().micStarting, false);
  assert.equal(page.resumeCount(), 1);
  assert.equal(page.counts().starts, 1);
  assert.equal(page.counts().cancellations, 0);
  assert.equal(page.counts().sends, 0);
});

test('native microphone permission rejection remains visible without entering recording', async () => {
  const page = mockPage({ waitForPermission: true });
  page.command('start');
  await page.advanceBy(1000);
  const error = new Error('Permission denied');
  error.name = 'NotAllowedError';
  page.permission.reject(error);
  await page.advanceBy(1000);
  assert.match(page.snapshot().micError, /麦克风权限/);
  assert.equal(page.pageError(), error);
  assert.equal(page.snapshot().micStarting, false);
  assert.equal(page.snapshot().segmentIndex, 0);
  assert.notEqual(page.snapshot().state, 'recording');
  assert.deepEqual(page.counts(), { starts: 1, cancellations: 0, sends: 0, samples: 0 });
});

test('Stop leaves automation off when an outstanding microphone request completes', async () => {
  const page = mockPage({ waitForPermission: true });
  page.command('start');
  await page.advanceBy(1000);
  page.command('stop');
  page.permission.resolve(page.stream);
  await page.advanceBy(2000);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.snapshot().state, 'off');
  assert.equal(page.snapshot().segmentIndex, 0);
  assert.deepEqual(page.counts(), { starts: 1, cancellations: 1, sends: 0, samples: 0 });
});

test('the first prompt may create a conversation and recording starts as soon as dictation is available', async () => {
  const page = mockPage({ pathname: '/', sendPrompt: true });
  page.command('start');
  await page.advanceBy(2500);
  assert.equal(page.counts().sends, 1);
  assert.equal(page.counts().starts, 0);
  assert.equal(page.snapshot().running, true);
  assert.match(page.snapshot().url, /\/c\/prompt-created-chat$/);

  page.enableDictation();
  await page.advanceBy(350);
  assert.equal(page.counts().starts, 1);
  assert.equal(page.snapshot().state, 'recording');
});

test('manual navigation to a different conversation stops automation before acting on its composer', async () => {
  const page = mockPage();
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.counts().starts, 1);

  page.navigate('/c/other');
  await page.advanceBy(2000);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.counts().starts, 1);
  assert.equal(page.counts().sends, 0);

  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.snapshot().segmentIndex, 1);
  assert.equal(page.counts().starts, 2);
});

test('manual navigation from a blank chat to a saved conversation cancels the queued first prompt', async () => {
  const page = mockPage({ pathname: '/', sendPrompt: true });
  page.command('start');
  await page.advanceBy(500);

  page.navigate('/c/existing-chat');
  await page.advanceBy(2500);
  assert.equal(page.snapshot().running, false);
  assert.deepEqual(page.counts(), { starts: 0, cancellations: 0, sends: 0, samples: 0 });
});

test('a first prompt waiting for its send button cannot submit in the destination', async () => {
  const page = mockPage({ pathname: '/', sendPrompt: true });
  page.disableSend();
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.counts().starts, 0);
  page.navigate('/c/other-chat');
  await page.advanceBy(7000);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.counts().sends, 0);
});

test('opening a sidebar link or using history is distinct from the first prompt creating a conversation', async () => {
  for (const move of [{ trustedLink: true }, { navigationType: 'traverse' }]) {
    const page = mockPage({ pathname: '/', sendPrompt: true, promotePrompt: false, reportNavigation: true });
    page.command('start');
    await page.advanceBy(800);
    assert.equal(page.counts().sends, 1);
    page.navigate('/c/existing-chat', move);
    page.enableDictation();
    assert.equal(page.snapshot().running, false);
    await page.advanceBy(3000);
    assert.equal(page.counts().starts, 0);
  }
});

test('automatic context-limit rollover still submits the first prompt and starts recording', async () => {
  const page = mockPage({ sendPrompt: true, reportNavigation: true });
  page.limitReached();
  page.command('start');
  await page.advanceBy(6000);
  assert.match(page.snapshot().url, /\/c\/prompt-created-chat$/);
  assert.equal(page.snapshot().running, true);
  assert.equal(page.counts().sends, 1);
  assert.equal(page.counts().starts, 1);
  page.enableDictation();
  await page.advanceBy(400);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.snapshot().segmentIndex, 1);
  assert.equal(page.counts().starts, 2);
});

test('clearing the destination composer cannot confirm a send from the previous conversation', async () => {
  const page = mockPage();
  page.command('start');
  await page.advanceBy(1000);
  page.finishTurn();
  await page.advanceBy(300);
  assert.equal(page.snapshot().state, 'finalizing');
  assert.equal(page.counts().sends, 1);
  page.navigate('/c/destination');
  await page.advanceBy(1500);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.snapshot().sentCount, 0);
  assert.equal(page.counts().sends, 1);
});

test('an outstanding microphone request stays with the conversation which opened it', async () => {
  const page = mockPage({ waitForPermission: true });
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().micStarting, true);

  page.navigate('/c/other');
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.counts().starts, 2);
  assert.equal(page.resumeCount(), 1);

  page.permission.resolve(page.stream);
  await page.advanceBy(1000);
  assert.equal(page.snapshot().segmentIndex, 1);
  assert.equal(page.resumeCount(), 1);
});

test('query and hash updates inside one conversation keep the current segment', async () => {
  const page = mockPage();
  page.command('start');
  await page.advanceBy(1000);
  page.navigate('?model=test#selected', { keepComposer: true });
  await page.advanceBy(1000);
  assert.equal(page.snapshot().running, true);
  assert.equal(page.snapshot().segmentIndex, 1);
  assert.equal(page.counts().starts, 1);
});

test('page startup still respects the explicit automatic-start preference', async () => {
  for (const optIn of [false, true]) {
    const page = mockPage();
    page.command('config', { autoStart: true, autoStartPreferenceSet: optIn });
    await page.advanceBy(6000);
    assert.equal(page.snapshot().running, optIn);
    assert.equal(page.counts().starts, Number(optIn));
  }
});

test('a manual stop or a route change during initialization suppresses page startup', async () => {
  for (const move of [
    (page) => { page.command('start'); page.command('stop'); },
    (page) => page.navigate('/c/other')
  ]) {
    const page = mockPage();
    page.command('config', { autoStart: true, autoStartPreferenceSet: true });
    move(page);
    await page.advanceBy(6000);
    assert.equal(page.snapshot().running, false);
    assert.equal(page.counts().starts, 0);
  }
});


test('ChatGPT resolves its own temporary conversation ID without stopping dictation', async () => {
  const id = 'f7abcd11-cbab-4e66-8ae6-934aa9ababe0';
  const page = mockPage({
    pathname: '/', sendPrompt: true, reportNavigation: true,
    promotePrompt: '/c/local-chatgpt%3A' + id
  });
  page.command('start');
  await page.advanceBy(2500);
  assert.equal(page.counts().sends, 1);
  page.navigate('/c/' + id, { keepComposer: true, navigationType: 'replace' });
  page.enableDictation();
  await page.advanceBy(350);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.counts().starts, 1);
});

test('a history entry opened from a temporary chat stops automation', async () => {
  const id = 'f7abcd11-cbab-4e66-8ae6-934aa9ababe0';
  const page = mockPage({
    pathname: '/', sendPrompt: true, reportNavigation: true,
    promotePrompt: '/c/local-chatgpt%3A' + id
  });
  page.command('start');
  await page.advanceBy(2500);
  page.navigate('/c/' + id, { keepComposer: true, navigationType: 'traverse' });
  page.enableDictation();
  await page.advanceBy(350);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.counts().starts, 0);
});

test('background tabs cannot claim automatic recording on load', async () => {
  const page = mockPage({ startsHidden: true });
  page.command('config', { autoStart: true, autoStartPreferenceSet: true });
  await page.advanceBy(6000);
  assert.equal(page.counts().starts, 0);
});


test('ChatGPT uses the visible microphone when a hidden duplicate comes first', async () => {
  const page = mockPage({ duplicateHiddenMic: true });
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.counts().starts, 1);
});

test('slow first-prompt route promotion after 12s preserves dictation without stopping', async () => {
  const page = mockPage({ pathname: '/', sendPrompt: true, promotePrompt: false, reportNavigation: true });
  page.command('start');
  await page.advanceBy(2500);
  assert.equal(page.counts().sends, 1);
  assert.equal(page.snapshot().running, true);

  // Server takes 12s (> old 8s SEND_CLEAR_WAIT_MS) to assign /c/<id>
  await page.advanceBy(12000);
  assert.equal(page.snapshot().running, true);
  page.navigate('/c/slow-created-chat', { keepComposer: true, navigationType: 'push' });
  page.enableDictation();
  await page.advanceBy(500);
  assert.equal(page.snapshot().running, true);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.counts().starts, 1);
});

test('provisional conversation ID resolving via pushState preserves dictation', async () => {
  const id = 'f7abcd11-cbab-4e66-8ae6-934aa9ababe0';
  const page = mockPage({
    pathname: '/', sendPrompt: true, reportNavigation: true,
    promotePrompt: '/c/local-chatgpt%3A' + id
  });
  page.command('start');
  await page.advanceBy(2500);
  assert.equal(page.counts().sends, 1);
  page.navigate('/c/' + id, { keepComposer: true, navigationType: 'push' });
  page.enableDictation();
  await page.advanceBy(400);
  assert.equal(page.snapshot().running, true);
  assert.equal(page.snapshot().state, 'recording');
});

test('project route (/g/.../project -> /g/.../c/<id>) injects prompt and keeps recording', async () => {
  const page = mockPage({
    pathname: '/g/g-p-demo123/project',
    sendPrompt: true,
    promotePrompt: '/g/g-p-demo123/c/proj-chat-1',
    reportNavigation: true
  });
  page.command('start');
  await page.advanceBy(2500);
  assert.equal(page.counts().sends, 1);
  assert.equal(page.snapshot().running, true);
  assert.match(page.snapshot().url, /\/g\/g-p-demo123\/c\/proj-chat-1$/);

  page.enableDictation();
  await page.advanceBy(500);
  assert.equal(page.snapshot().state, 'recording');
  assert.equal(page.counts().starts, 1);
});

test('zero-opacity or aria-hidden duplicate buttons are skipped in favor of visible composer-form button', async () => {
  let time = 100000;
  let timerId = 0;
  const timers = new Map();
  const location = new URL('/c/scope-test', 'https://fixture.invalid');
  let receiveMessage;
  let ui = 'idle';
  let formStarts = 0;
  let offFormStarts = 0;
  const stream = {};

  const zeroOpacityMic = {
    disabled: false,
    _style: { opacity: '0', display: 'block', visibility: 'visible', pointerEvents: 'auto' },
    getClientRects: () => [{ width: 20, height: 20 }],
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    closest: () => null,
    getAttribute: () => null,
    click() { throw new Error('Clicked zero-opacity mic'); }
  };
  const ariaHiddenMic = {
    disabled: false,
    _style: { opacity: '1', display: 'block', visibility: 'visible', pointerEvents: 'auto' },
    getClientRects: () => [{ width: 20, height: 20 }],
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    closest: (sel) => (sel.includes('aria-hidden') ? {} : null),
    getAttribute: () => null,
    click() { throw new Error('Clicked aria-hidden mic'); }
  };
  const offFormVisibleMic = {
    disabled: false,
    _style: { opacity: '1', display: 'block', visibility: 'visible', pointerEvents: 'auto' },
    getClientRects: () => [{ width: 20, height: 20 }],
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    closest: () => null,
    getAttribute: () => null,
    click() { offFormStarts += 1; }
  };
  const realFormMic = {
    disabled: false,
    _style: { opacity: '1', display: 'block', visibility: 'visible', pointerEvents: 'auto' },
    getClientRects: () => [{ width: 20, height: 20 }],
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    closest: () => null,
    getAttribute: () => null,
    click() {
      formStarts += 1;
      ui = 'recording';
      navigator.mediaDevices.getUserMedia({ audio: true });
    }
  };
  const formScope = {
    querySelector(sel) { return sel === 'button[aria-label="听写"]' && ui === 'idle' ? realFormMic : null; },
    querySelectorAll(sel) { return sel === 'button[aria-label="听写"]' && ui === 'idle' ? [realFormMic] : []; }
  };
  const composer = {
    innerText: '',
    focus() {},
    getClientRects: () => [{ width: 200, height: 40 }],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    closest: (sel) => (sel === 'form' ? formScope : null)
  };
  const stopBtn = {
    disabled: false,
    getClientRects: () => [{ width: 20, height: 20 }],
    getAttribute: () => null,
    click() { ui = 'idle'; }
  };
  const navigator = { mediaDevices: { getUserMedia: () => Promise.resolve(stream) } };
  const document = {
    visibilityState: 'visible',
    body: { innerText: '' },
    addEventListener() {},
    querySelector(sel) {
      if (sel.includes('contenteditable')) return composer;
      if (sel === 'button[aria-label="听写"]' && ui === 'idle') return zeroOpacityMic;
      if (sel === 'button[aria-label="停止听写"]' && ui === 'recording') return stopBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'button[aria-label="听写"]' && ui === 'idle') {
        return [zeroOpacityMic, ariaHiddenMic, offFormVisibleMic, realFormMic];
      }
      return [];
    }
  };
  const window = {
    getComputedStyle: (el) => el?._style || { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    addEventListener(type, cb) { if (type === 'message') receiveMessage = cb; },
    postMessage() {},
    AudioContext: class {
      sampleRate = 48000;
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return { disconnect() {}, getFloatTimeDomainData(b) { b.fill(0.01); } }; }
    }
  };
  const localStorage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} };
  const schedule = (cb, delay, interval = 0) => {
    const id = ++timerId;
    timers.set(id, { cb, at: time + delay, interval });
    return id;
  };
  const clear = (id) => timers.delete(id);
  runInNewContext(hook, {
    window, document, navigator, location, localStorage, URL,
    Date: class extends Date { static now() { return time; } },
    setTimeout: schedule,
    setInterval: (cb, delay) => schedule(cb, delay, delay),
    clearTimeout: clear,
    clearInterval: clear
  });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'config', payload: { saveEnabled: false } } });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'start' } });
  const until = time + 1000;
  await new Promise(setImmediate);
  for (;;) {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next || next[1].at > until) break;
    const [id, timer] = next;
    time = timer.at;
    if (timer.interval) timer.at += timer.interval;
    else timers.delete(id);
    timer.cb();
    await new Promise(setImmediate);
  }
  assert.equal(formStarts, 1);
  assert.equal(offFormStarts, 0);
  assert.equal(window.__gadMain.api.snapshot().state, 'recording');
});

test('watchdog does not double-run finalizingTick while waiting 7s for slow send clear', async () => {
  let time = 100000;
  let timerId = 0;
  const timers = new Map();
  const location = new URL('/c/watchdog-test', 'https://fixture.invalid');
  let receiveMessage;
  let ui = 'idle';
  let sendClicks = 0;
  let watchdogRestarts = 0;
  const stream = {};
  const composer = { innerText: '', focus() {} };
  const mic = {
    disabled: false,
    getAttribute: () => null,
    click() {
      ui = 'recording';
      navigator.mediaDevices.getUserMedia({ audio: true });
    }
  };
  const stopBtn = { getAttribute: () => null, click() { ui = 'idle'; } };
  const sendBtn = {
    disabled: false,
    getAttribute: () => null,
    click() {
      sendClicks += 1;
      ui = 'idle';
      // Clear composer after 6.5s (> 5s old watchdog threshold, < 8s SEND_CLEAR_WAIT_MS)
      schedule(() => { composer.innerText = ''; }, 6500);
    }
  };
  const navigator = { mediaDevices: { getUserMedia: () => Promise.resolve(stream) } };
  const document = {
    visibilityState: 'visible',
    body: { innerText: '' },
    addEventListener() {},
    querySelector(sel) {
      if (sel.includes('contenteditable')) return composer;
      if (sel === 'button[aria-label="听写"]' && ui === 'idle') return mic;
      if (sel === 'button[aria-label="停止听写"]' && ui === 'recording') return stopBtn;
      if (sel === '[data-testid="send-button"]') return sendBtn;
      return null;
    },
    querySelectorAll: () => []
  };
  const window = {
    addEventListener(type, cb) { if (type === 'message') receiveMessage = cb; },
    postMessage(data) {
      if (data?.type === 'log' && String(data.payload?.message || '').includes('自动重启')) {
        watchdogRestarts += 1;
      }
    },
    AudioContext: class {
      sampleRate = 48000;
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return { disconnect() {}, getFloatTimeDomainData(b) { b.fill(0.08); } }; }
    }
  };
  const localStorage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} };
  const schedule = (cb, delay, interval = 0) => {
    const id = ++timerId;
    timers.set(id, { cb, at: time + delay, interval });
    return id;
  };
  const clear = (id) => timers.delete(id);
  runInNewContext(hook, {
    window, document, navigator, location, localStorage, URL,
    Date: class extends Date { static now() { return time; } },
    setTimeout: schedule,
    setInterval: (cb, delay) => schedule(cb, delay, delay),
    clearTimeout: clear,
    clearInterval: clear
  });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'config', payload: {
    saveEnabled: false, maxSegmentSec: 20, minSpeechSec: 1, minSegmentSec: 2, pauseCeilMs: 500, pauseFloorMs: 200
  } } });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'start' } });

  const advance = async (ms) => {
    const until = time + ms;
    await new Promise(setImmediate);
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      const [id, timer] = next;
      time = timer.at;
      if (timer.interval) timer.at += timer.interval;
      else timers.delete(id);
      timer.cb();
      await new Promise(setImmediate);
    }
    time = until;
  };

  await advance(1000);
  assert.equal(window.__gadMain.api.snapshot().state, 'recording');
  // Simulate slow transcription: page ends dictation with draft still in box
  ui = 'idle';
  composer.innerText = 'delayed segment text';
  await advance(7500);
  assert.equal(watchdogRestarts, 0);
  assert.equal(sendClicks, 1);
  assert.equal(window.__gadMain.api.snapshot().sentCount, 1);
});

test('background service worker enforces a single active recorder tab via claimRecorder/yieldRecorder', async () => {
  const bgSource = readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8');
  let onMessageCb = null;
  let onRemovedCb = null;
  const sessionStore = new Map();
  const sentToTabs = [];
  const chrome = {
    action: { onClicked: { addListener() {} } },
    runtime: {
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      onMessage: { addListener(cb) { onMessageCb = cb; } }
    },
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async (k) => ({ [k]: sessionStore.get(k) }),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
        remove: async (k) => { sessionStore.delete(k); }
      }
    },
    tabs: {
      onRemoved: { addListener(cb) { onRemovedCb = cb; } },
      async sendMessage(tabId, msg) { sentToTabs.push({ tabId, msg }); }
    }
  };
  runInNewContext(bgSource, { chrome, fetch: async () => ({ ok: false }), URL, Blob: undefined, setTimeout, AbortSignal });
  const dispatch = (msg, tabId) => new Promise((resolve) => {
    const keepOpen = onMessageCb(msg, { tab: { id: tabId } }, resolve);
    if (!keepOpen) resolve(undefined);
  });

  const c1 = await dispatch({ type: 'claimRecorder' }, 101);
  assert.equal(c1.activeTabId, 101);
  assert.equal(sentToTabs.length, 0);

  const c2 = await dispatch({ type: 'claimRecorder' }, 202);
  assert.equal(c2.previousTabId, 101);
  assert.equal(c2.activeTabId, 202);
  assert.equal(sentToTabs.length, 1);
  assert.equal(sentToTabs[0].tabId, 101);
  assert.equal(sentToTabs[0].msg.type, 'yieldRecorder');

  // Closing an unrelated tab keeps 202 active; closing 202 clears the lock.
  onRemovedCb(101);
  await new Promise(setImmediate);
  const c3 = await dispatch({ type: 'claimRecorder' }, 303);
  assert.equal(c3.previousTabId, 202);
  onRemovedCb(303);
  await new Promise(setImmediate);
  const c4 = await dispatch({ type: 'claimRecorder' }, 404);
  assert.equal(c4.previousTabId, null);
});

test('custom stop reason updates last log in page-hook', async () => {
  const page = mockPage();
  page.command('start');
  await page.advanceBy(1000);
  page.command('stop', { reason: '另一标签页已开始自动听写，本页已自动停止' });
  await page.advanceBy(200);
  assert.equal(page.snapshot().running, false);
  assert.equal(page.snapshot().state, 'off');
});

test('processSaveQueue does not hijack a pending root job created by another tab', async () => {
  let time = 100000;
  let timerId = 0;
  const timers = new Map();
  const location = new URL('/c/other-tab-chat', 'https://fixture.invalid');
  const foreignJob = {
    saveId: 's-foreign-root-1',
    index: 1,
    at: 99000,
    url: 'https://fixture.invalid/',
    routeKey: 'https://fixture.invalid/',
    tabSessionId: 't-other-tab-xyz',
    queuedAt: 99000,
    sessionStart: 99000,
    durationSec: 10,
    speechSec: 5,
    course: 'TestCourse',
    subDir: '',
    userOrdinal: 1,
    userFingerprint: '',
    userLooseFingerprint: '',
    userFingerprintSource: '',
    blocked: false,
    lastError: ''
  };
  const storageMap = new Map([['gad.pageSaveJob.v1:' + foreignJob.saveId, JSON.stringify(foreignJob)]]);
  const localStorage = {
    get length() { return storageMap.size; },
    key: (i) => Array.from(storageMap.keys())[i],
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };
  // Object.keys(localStorage) is used in restoreSaveQueue()
  Object.defineProperty(localStorage, 'gad.pageSaveJob.v1:' + foreignJob.saveId, {
    enumerable: true,
    get: () => storageMap.get('gad.pageSaveJob.v1:' + foreignJob.saveId)
  });
  let receiveMessage;
  const document = {
    visibilityState: 'visible',
    body: { innerText: '' },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const window = {
    addEventListener(type, cb) { if (type === 'message') receiveMessage = cb; },
    postMessage() {},
    AudioContext: class {
      sampleRate = 48000;
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return { disconnect() {}, getFloatTimeDomainData() {} }; }
    }
  };
  const navigator = { mediaDevices: { getUserMedia: async () => ({}) } };
  const schedule = (cb, delay, interval = 0) => {
    const id = ++timerId;
    timers.set(id, { cb, at: time + delay, interval });
    return id;
  };
  runInNewContext(hook, {
    window, document, navigator, location, localStorage, URL,
    Date: class extends Date { static now() { return time; } },
    setTimeout: schedule,
    setInterval: (cb, delay) => schedule(cb, delay, delay),
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id)
  });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'config', payload: { saveEnabled: true } } });
  const until = time + 3500;
  await new Promise(setImmediate);
  for (;;) {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next || next[1].at > until) break;
    const [id, timer] = next;
    time = timer.at;
    if (timer.interval) timer.at += timer.interval;
    else timers.delete(id);
    timer.cb();
    await new Promise(setImmediate);
  }
  const stored = JSON.parse(storageMap.get('gad.pageSaveJob.v1:' + foreignJob.saveId));
  assert.equal(stored.routeKey, 'https://fixture.invalid/');
  assert.equal(stored.tabSessionId, 't-other-tab-xyz');
});

test('processSaveQueue extracts new [data-response-body] ChatGPT DOM without MarkdownRoot', async () => {
  class MockNode {
    constructor({ tagName = 'DIV', attrs = {}, innerText = '', children = [], parentElement = null } = {}) {
      this.tagName = tagName;
      this.attrs = { ...attrs };
      this.innerText = innerText;
      this.children = children;
      this.parentElement = parentElement;
      for (const c of this.children) c.parentElement = this;
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    closest() { return null; }
    getClientRects() { return [{ width: 10, height: 10 }]; }
    getBoundingClientRect() { return { width: 10, height: 10 }; }
    matches(sel) {
      const cls = String(this.attrs.class || '').split(/\s+/).filter(Boolean);
      if (sel === '[class~="group/user-message"]') return cls.includes('group/user-message');
      if (sel === '[data-response-body]') return Object.prototype.hasOwnProperty.call(this.attrs, 'data-response-body');
      if (sel === '[data-chatgpt-assistant-response]') return Object.prototype.hasOwnProperty.call(this.attrs, 'data-chatgpt-assistant-response');
      if (sel === '[data-testid="stop-button"]') return this.attrs['data-testid'] === 'stop-button';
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
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      }
    }
    cloneNode(deep = true) {
      const copy = new MockNode({
        tagName: this.tagName,
        attrs: this.attrs,
        innerText: this.innerText,
        children: deep ? this.children.map((c) => c.cloneNode(true)) : []
      });
      Object.defineProperty(copy, 'innerText', {
        get: () => copy.children.length
          ? copy.children.map((c) => c.innerText).filter(Boolean).join('\n\n')
          : this.innerText
      });
      return copy;
    }
    compareDocumentPosition(other) {
      const aIdx = turns.findIndex((t) => t === this || t.children.includes(this));
      const bIdx = turns.findIndex((t) => t === other || t.children.includes(other));
      return aIdx < bIdx ? 4 : (aIdx > bIdx ? 2 : 0);
    }
  }

  const userTurn = new MockNode({ attrs: { class: 'group/user-message' }, innerText: 'Heute sprechen wir ueber Katalysatoren.' });
  const srHeader = new MockNode({ tagName: 'H4', attrs: { class: 'sr-only', 'data-conversation-role': 'assistant' }, innerText: 'ChatGPT 说：' });
  const body = new MockNode({ attrs: { 'data-response-body': 'msg-1' }, innerText: '今天我们讨论催化剂。' });
  const actions = new MockNode({ attrs: { 'data-markdown-copy': 'exclude' }, innerText: '复制' });
  const asstTurn = new MockNode({ attrs: { 'data-chatgpt-assistant-response': '' }, children: [srHeader, body, actions] });

  const job = {
    saveId: 's-new-dom-1',
    index: 1,
    at: 199000,
    url: 'https://fixture.invalid/c/new-dom-save-1',
    routeKey: 'https://fixture.invalid/c/new-dom-save-1',
    queuedAt: 199000,
    sessionStart: 199000,
    durationSec: 12,
    speechSec: 9,
    course: 'TestCourse',
    subDir: '原始录音',
    userOrdinal: 1,
    userFingerprint: '',
    userLooseFingerprint: '',
    userFingerprintSource: '',
    blocked: false,
    lastError: '',
    lastSeen: '',
    stable: 0
  };

  let time = 200000;
  let timerId = 0;
  const timers = new Map();
  const location = new URL('/c/new-dom-save-1', 'https://fixture.invalid');
  const storageMap = new Map([['gad.pageSaveJob.v1:' + job.saveId, JSON.stringify(job)]]);
  const localStorage = {
    get length() { return storageMap.size; },
    key: (i) => Array.from(storageMap.keys())[i],
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };
  Object.defineProperty(localStorage, 'gad.pageSaveJob.v1:' + job.saveId, {
    enumerable: true,
    get: () => storageMap.get('gad.pageSaveJob.v1:' + job.saveId)
  });
  let receiveMessage;
  const saves = [];
  const turns = [userTurn, asstTurn];
  let stopBtn = new MockNode({ tagName: 'BUTTON', attrs: { 'data-testid': 'stop-button', 'aria-label': '停止流式传输' } });
  const document = {
    visibilityState: 'visible',
    body: { innerText: '' },
    addEventListener() {},
    querySelector(sel) {
      if (stopBtn && (sel === '[data-testid="stop-button"]' || sel === 'button[aria-label="停止流式传输"]')) return stopBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (stopBtn && (sel === '[data-testid="stop-button"]' || sel === 'button[aria-label="停止流式传输"]')) return [stopBtn];
      const res = [];
      const walk = (n) => {
        if (n.matches(sel)) res.push(n);
        for (const c of n.children) walk(c);
      };
      for (const t of turns) walk(t);
      return res;
    }
  };
  const window = {
    addEventListener(type, cb) { if (type === 'message') receiveMessage = cb; },
    postMessage(d) { if (d && d.type === 'save') saves.push(d.payload); },
    AudioContext: class {
      sampleRate = 48000;
      resume() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return { disconnect() {}, getFloatTimeDomainData() {} }; }
    }
  };
  const navigator = { mediaDevices: { getUserMedia: async () => ({}) } };
  const schedule = (cb, delay, interval = 0) => {
    const id = ++timerId;
    timers.set(id, { cb, at: time + delay, interval });
    return id;
  };
  runInNewContext(hook, {
    window, document, navigator, location, localStorage, URL,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    Date: class extends Date { static now() { return time; } },
    setTimeout: schedule,
    setInterval: (cb, delay) => schedule(cb, delay, delay),
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id)
  });
  receiveMessage({ data: { __gad: true, dir: 'main', type: 'config', payload: { saveEnabled: true, saveCourse: 'TestCourse' } } });
  const step = async (ms) => {
    const until = time + ms;
    await new Promise(setImmediate);
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      const [id, timer] = next;
      time = timer.at;
      if (timer.interval) timer.at += timer.interval;
      else timers.delete(id);
      timer.cb();
      await new Promise(setImmediate);
    }
  };
  // While stop-button is present, must NOT submit save
  await step(4000);
  assert.equal(saves.length, 0);
  // Once streaming finishes, two stable ticks (~3s) publish the clean answer without sr-only header
  stopBtn = null;
  await step(3500);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].user, 'Heute sprechen wir ueber Katalysatoren.');
  assert.equal(saves[0].assistant, '今天我们讨论催化剂。');
  assert.equal(saves[0].course, 'TestCourse');
});

function virtualTranscript() {
  let nodes = [];
  function add(attributes, text, parentElement = null, tagName = 'DIV') {
    const node = {
      nodeType: 1, tagName, parentElement, innerText: text,
      getAttribute(name) { return attributes[name] ?? null; },
      hasAttribute(name) { return Object.hasOwn(attributes, name); },
      get firstElementChild() { return this.childNodes?.find((child) => child.nodeType === 1) || null; },
      matches(selector) {
        return selector.split(',').some((part) => {
          part = part.trim();
          if (part === tagName.toLowerCase()) return true;
          if (part.startsWith('.')) return (attributes.class || '').split(' ').includes(part.slice(1));
          const match = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
          return !!match && Object.hasOwn(attributes, match[1]) &&
            (match[2] === undefined || attributes[match[1]] === match[2]);
        });
      },
      closest(selector) {
        for (let ancestor = this; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.matches(selector)) return ancestor;
        }
        return null;
      },
      cloneNode() { return { innerText: text, querySelectorAll: () => [] }; },
      compareDocumentPosition(other) { return nodes.indexOf(this) < nodes.indexOf(other) ? 4 : 2; }
    };
    nodes.push(node);
    return node;
  }
  function addContent(element, content) {
    element.childNodes = content.map((item) => {
      if (typeof item === 'string') return { nodeType: 3, nodeValue: item };
      const [tag, attributes, ...children] = item;
      const child = add(attributes, '', element, tag.toUpperCase());
      addContent(child, children);
      return child;
    });
  }
  return {
    query: (selector) => nodes.filter((node) => node.matches(selector)),
    show(rows) {
      nodes = [];
      for (const [id, user, answer, owner = id] of rows) {
        const accepted = add({ 'data-accepted-prompt-id': id }, user);
        add({ 'data-user-message-bubble': '' }, user, accepted);
        if (answer !== undefined) {
          const wrapper = add({ 'data-chatgpt-assistant-response': '', 'data-chatgpt-search-unit-key': owner + ':1:assistant' }, answer);
          const body = add({ 'data-response-body': 'answer-' + id }, String(answer), wrapper);
          if (Array.isArray(answer)) addContent(body, answer);
        }
      }
    }
  };
}

function fixtureStorage() {
  const values = {};
  Object.defineProperties(values, {
    getItem: { value: (key) => values[key] ?? null },
    setItem: { value: (key, value) => { values[key] = value; } },
    removeItem: { value: (key) => { delete values[key]; } }
  });
  return values;
}

test('virtualized three-turn conversation binds a delayed native transcript by ID, resumes in its own chat and retries the same payload', async () => {
  const transcriptDom = virtualTranscript();
  const localStorage = fixtureStorage();
  const pathname = '/g/' + 'long-course-name-'.repeat(8) + '/c/original';
  const page = mockPage({ transcriptDom, pathname, localStorage, nativeTranscribe: true });
  const a = ['id-a', 'Erster', 'First answer'];
  const b = ['id-b', 'Zweiter', 'Second answer'];
  const c = ['id-c', 'Wiederholung', 'Old answer'];
  transcriptDom.show([a, b, c]);
  page.command('config', { saveEnabled: true, saveCourse: 'TestCourse', maxSegmentSec: 20, minSpeechSec: 1 });
  page.command('start');
  await page.advanceBy(22000);
  assert.equal(page.snapshot().sentCount, 1);
  const job = page.state.saveQueue[0];
  assert.equal(job.previousUserId, c[0]);
  assert.equal(job.userMessageId, '');
  assert.equal(job.userFingerprint, '');
  assert.equal(page.saves.length, 0);
  page.command('stop');

  const d = ['id-d', 'Wiederholung'];
  transcriptDom.show([b, c, d]);
  await page.advanceBy(2200);
  assert.equal(job.userMessageId, d[0]);
  assert.equal(JSON.parse(localStorage.getItem('gad.pageSaveJob.v1:' + job.saveId)).userMessageId, d[0]);
  assert.equal(page.saves.length, 0);
  // A stale answer subtree attached after a new user must not be archived as theirs.
  transcriptDom.show([b, c, [...d, 'Old answer', c[0]]]);
  await page.advanceBy(6500);
  assert.equal(page.saves.length, 0);

  const resumed = mockPage({ transcriptDom, pathname, localStorage, reportNavigation: true });
  resumed.command('config', { saveEnabled: true });
  resumed.navigate('/c/another', { trustedLink: true });
  transcriptDom.show([[d[0], d[1], 'Answer in another conversation']]);
  await resumed.advanceBy(7000);
  assert.equal(resumed.saves.length, 0);
  resumed.navigate(pathname + '?model=alternate');
  transcriptDom.show([b, c, [d[0], 'Changed transcript', 'Answer to the changed transcript']]);
  await resumed.advanceBy(6500);
  assert.equal(resumed.saves.length, 0);
  transcriptDom.show([b, c, [...d, 'New answer']]);
  await resumed.advanceBy(6500);
  assert.equal(resumed.saves.length, 1);
  const saved = resumed.saves[0];
  assert.equal(saved.saveId, job.saveId);
  assert.equal(saved.user, d[1]);
  assert.equal(saved.assistant, 'New answer');
  assert.equal(new URL(saved.url).pathname, pathname);
  resumed.command('saveResult', { ok: false, saveId: saved.saveId, retryable: true, error: 'Offline' });
  await resumed.advanceBy(6500);
  assert.equal(resumed.saves.length, 2);
  assert.deepEqual(resumed.saves[1], saved);
  resumed.command('saveResult', { ok: true, saveId: saved.saveId });
  assert.equal(localStorage.getItem('gad.pageSaveJob.v1:' + saved.saveId), null);
});

test('two delayed composer sends in a long URL keep distinct IDs and stay after the pre-send turn', async () => {
  const transcriptDom = virtualTranscript();
  const pathname = '/g/' + 'long-course-name-'.repeat(8) + '/c/same';
  const page = mockPage({ transcriptDom, pathname });
  const rows = [
    ['one', 'First', 'First answer'], ['two', 'Repeated', 'Wrong old answer'], ['three', 'Third', 'Third answer']
  ];
  transcriptDom.show(rows);
  page.command('config', { saveEnabled: true, saveCourse: 'TestCourse' });
  page.command('start');
  await page.advanceBy(1000);
  assert.equal(page.state.segment.userTurnBase, 3);
  for (const id of ['four', 'five']) {
    page.finishTurn('Repeated');
    await page.advanceBy(2000);
    const job = page.state.saveQueue.at(-1);
    assert.equal(job.userMessageId, '');
    transcriptDom.show([['unrelated', 'Repeated', 'Wrong old answer']]);
    await page.advanceBy(5500);
    assert.equal(job.userMessageId, '');
    rows.shift();
    rows.push([id, 'Repeated', 'Only answer ' + id]);
    transcriptDom.show(rows);
    await page.advanceBy(6500);
    assert.equal(job.userMessageId, id);
  }
  assert.deepEqual(page.saves.map((item) => item.assistant), ['Only answer four', 'Only answer five']);
  assert.equal(new Set(page.saves.map((item) => item.saveId)).size, 2);
  assert.ok(page.saves.every((item) => /^[a-zA-Z0-9._:-]{1,160}$/.test(item.saveId)));
});

test('archives ChatGPT answer paragraphs, list items, line breaks and code without interface text', async () => {
  const transcriptDom = virtualTranscript();
  const page = mockPage({ transcriptDom });
  const previous = ['previous', 'Old transcript', 'Old answer'];
  transcriptDom.show([previous]);
  page.command('config', { saveEnabled: true, saveCourse: 'TestCourse' });
  page.command('start');
  await page.advanceBy(1000);
  page.finishTurn('New transcript');
  await page.advanceBy(2000);
  page.command('stop');

  transcriptDom.show([previous, ['current', 'New transcript', [
    ['p', {}, 'Erster ', ['strong', {}, 'Absatz.']],
    ['p', {}, 'Zweiter Absatz.', ['br', {}], 'Nächste Zeile.'],
    ['ul', {}, ['li', {}, ['p', {}, 'Listenpunkt eins.']], ['li', {}, 'Listenpunkt zwei.']],
    ['pre', {}, ['code', {}, 'if ready:\n    run()']],
    ['button', {}, 'Copy'],
    ['span', { class: 'sr-only' }, 'Generated answer'],
    ['span', { 'aria-hidden': 'true' }, 'Aria hidden'],
    ['span', { style: 'display:none' }, 'CSS hidden'],
    ['span', { 'data-markdown-copy': 'exclude' }, 'Interface']
  ]]]);
  await page.advanceBy(6500);
  assert.equal(page.saves.length, 1);
  assert.equal(page.saves[0].assistant, [
    'Erster Absatz.',
    'Zweiter Absatz.\nNächste Zeile.',
    '- Listenpunkt eins.\n- Listenpunkt zwei.',
    'if ready:\n    run()'
  ].join('\n\n'));
});

test('a late identical transcript cannot claim a user ID already bound by another pending job', async () => {
  const transcriptDom = virtualTranscript();
  const page = mockPage({ transcriptDom });
  const previous = ['previous', 'Old transcript', 'Old answer'];
  transcriptDom.show([previous]);
  page.command('config', { saveEnabled: true, saveCourse: 'TestCourse' });
  page.command('start');
  await page.advanceBy(1000);
  for (let i = 0; i < 2; i += 1) {
    page.finishTurn('Repeated');
    await page.advanceBy(2500);
  }
  page.command('stop');
  assert.equal(page.state.saveQueue.length, 2);

  const first = ['first', 'Repeated', 'First answer'];
  transcriptDom.show([previous, first]);
  await page.advanceBy(6500);
  assert.deepEqual(page.saves.map((item) => item.assistant), ['First answer']);
  page.command('saveResult', { ok: true, saveId: page.saves[0].saveId });
  await page.advanceBy(6500);
  assert.equal(page.saves.length, 1);

  transcriptDom.show([previous, first, ['second', 'Repeated', 'Second answer']]);
  await page.advanceBy(6500);
  assert.deepEqual(page.saves.map((item) => item.assistant), ['First answer', 'Second answer']);
});

test('only the current blank-chat visit can migrate a save through the provisional route', async () => {
  const transcriptDom = virtualTranscript();
  const project = '/g/fixture/project?model=fixture';
  const page = mockPage({ transcriptDom, pathname: project, reportNavigation: true });
  page.command('config', { saveEnabled: true, saveCourse: 'TestCourse' });
  async function sendFirst() {
    page.command('start');
    await page.advanceBy(1000);
    page.finishTurn('Repeated');
    await page.advanceBy(2000);
    page.command('stop');
    return page.state.saveQueue.at(-1);
  }
  const old = await sendFirst();
  page.navigate('/g/fixture/c/other', { trustedLink: true });
  page.navigate(project, { trustedLink: true });
  const current = await sendFirst();
  page.navigate('/g/fixture/c/local-fixture');
  page.navigate('/g/fixture/c/created', { navigationType: 'replace' });
  transcriptDom.show([['accepted', 'Repeated', 'New project answer']]);
  await page.advanceBy(6500);
  assert.notEqual(current.saveId, old.saveId);
  assert.equal(page.saves.length, 1);
  assert.equal(page.saves[0].saveId, current.saveId);
  assert.equal(new URL(page.saves[0].url).pathname, '/g/fixture/c/created');
  assert.equal(new URL(old.url).pathname, '/g/fixture/project');
});
