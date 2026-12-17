import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const worker = readFileSync(new URL('../../extension/app-audio-worker.js', import.meta.url), 'utf8');
const frame = readFileSync(new URL('../../extension/app-audio-frame.js', import.meta.url), 'utf8');
const stream = readFileSync(new URL('../../extension/app-audio-stream.js', import.meta.url), 'utf8');
const processor = readFileSync(new URL('../../extension/app-audio-processor.js', import.meta.url), 'utf8');

const resource = { id: 'test', tab: { id: 12 }, frameId: 7, url: 'chrome-extension://test/app-audio-frame.html' };

function workerFixture() {
  let authorize, connect, transfer;
  const chrome = {
    tabs: { onRemoved: { addListener() {} } },
    runtime: { id: 'test', getURL: path => 'chrome-extension://test/' + path,
      onConnect: { addListener(fn) { connect = fn; } },
      onMessage: { addListener(fn) { authorize = fn; } } }
  };
  const self = { addEventListener(name, fn) { if (name === 'message') transfer = fn; } };
  runInNewContext(worker, { self, chrome, crypto, AbortController, setInterval, clearInterval });
  return {
    self,
    grant(origin) {
      let response;
      authorize({ type: 'gad-app-authorize' }, { ...resource, frameId: 0, origin }, value => { response = value; });
      return response;
    },
    connect(sender) {
      let send, receive, disconnect;
      connect({
        sender, name: 'gad-app-frame',
        onDisconnect: { addListener(fn) { disconnect = fn; } },
        onMessage: { addListener(fn) { send = fn; } },
        postMessage(message) { receive(message); }
      });
      return {
        postMessage(message) { send?.(message); },
        onMessage: { addListener(fn) { receive = fn; } },
        disconnect() { disconnect?.(); }
      };
    },
    transfer(data, ports) { transfer({ source: resource, data, ports }); }
  };
}

test('only the authorizing tab and origin can redeem a grant once', () => {
  const bg = workerFixture();
  const origin = 'https://chatgpt.com';
  const { token } = bg.grant(origin);
  const redeem = (sender, site = origin) => {
    const port = bg.connect(sender);
    let response;
    port.onMessage.addListener(grant => { response = grant?.valid; });
    port.postMessage({ origin: site, token });
    return response;
  };
  assert.equal(redeem({ ...resource, tab: { id: 13 } }), false);
  assert.equal(redeem({ ...resource, frameId: 0 }), undefined);
  assert.equal(redeem(resource, 'https://example.com'), false);
  assert.equal(redeem(resource), true);
  assert.equal(redeem(resource), false);
});

test('closing the approved frame aborts its native stream and the transfer cannot be replayed', async () => {
  const bg = workerFixture();
  const origin = 'https://chatgpt.com';
  const { token } = bg.grant(origin);
  const life = bg.connect(resource);
  life.onMessage.addListener(grant => assert.equal(grant.valid, true));
  life.postMessage({ token, origin });
  let calls = 0, signal;
  bg.self.gadReadAppAudio = async (_port, _samples, controller) => {
    calls++;
    signal = controller.signal;
  };
  const data = { type: 'gad-app-stream', token };
  bg.transfer(data, [{}, {}]);
  bg.transfer(data, [{}, {}]);
  assert.equal(calls, 1);
  assert.equal(signal.aborted, false);
  life.disconnect();
  assert.ok(signal.aborted);
});

async function open(chunks, origin = 'https://chatgpt.com') {
  const events = [];
  let receive, request;
  const window = { parent: {}, addEventListener(type, cb) { if (type === 'message') receive = cb; } };
  const bg = workerFixture();
  const grant = bg.grant(origin);
  const closed = Promise.withResolvers();
  const chrome = { runtime: { connect: () => bg.connect(resource) } };
  const navigator = { serviceWorker: { controller: { postMessage: bg.transfer } } };
  runInNewContext(frame, { chrome, window, navigator });
  runInNewContext(stream, {
    self: bg.self, TextDecoder,
    fetch: async (url, options) => {
      request = { url, options };
      return new Response(new ReadableStream({
        start(pipe) {
          for (const chunk of chunks) pipe.enqueue(chunk);
          pipe.close();
        }
      }));
    }
  });
  await receive({
    source: window.parent, origin, data: { type: 'gad-app-source', token: grant?.token },
    ports: [
      { postMessage: m => events.push(m), close: closed.resolve },
      { postMessage: data => events.push({ type: 'pcm', data }), close() {} }
    ]
  });
  if (grant) await closed.promise;
  return { events: events.filter(e => e.type !== 'selecting'), request };
}

test('Windows relay parses a fragmented UTF-8 header and preserves every PCM byte', async () => {
  const header = Buffer.from('GAD1\n{"name":"会议"}\n');
  const pcm = Buffer.alloc(32771, 0x7f);
  pcm[4] = 10;
  const { events, request } = await open([
    ...Array.from(header.subarray(0, -1), byte => Uint8Array.of(byte)),
    Buffer.concat([header.subarray(-1), pcm])
  ]);
  assert.equal(request.url, 'http://127.0.0.1:8799/app-audio');
  assert.equal(request.options.headers['X-GAD-App-Audio'], '1');
  assert.equal(events[0].name, '会议');
  assert.deepEqual(Buffer.concat(events.filter(e => e.type === 'pcm').map(e => e.data)), pcm);
  assert.equal(events.at(-1).type, 'error');
  assert.ok(request.options.signal.aborted);
});

test('rejects untrusted pages and sends cancellation without any audio', async () => {
  assert.equal((await open([], 'https://example.com')).request, undefined);
  const { events } = await open([Buffer.from('GAD1\n{"error":"已取消"}\ntrailing')], 'https://gemini.google.com');
  assert.equal(events.length, 1);
  assert.equal(events[0].message, '已取消');
});

test('app audio waits for a buffered signal before giving the site an audio-only stream', async () => {
  const code = readFileSync(new URL('../../extension/app-audio.js', import.meta.url), 'utf8');
  const window = new EventTarget();
  const output = { stream: { getTracks: () => [] } };
  let closed = false, frame, port, handedOff, audio;
  const document = {
    createElement() {
      return {
        style: {}, setAttribute() {}, remove() {}, contentWindow: { postMessage() {} },
        dispatchEvent() { handedOff = this.srcObject; return false; }
      };
    },
    documentElement: { appendChild(el) { if (el.contentWindow && el.src) frame = el; } }
  };
  class MessageChannel {
    constructor() { this.port1 = port = { close() { closed = true; } }; this.port2 = {}; }
  }
  class AudioContext {
    audioWorklet = { async addModule() {} };
    createMediaStreamDestination() { return output; }
    async resume() {}
    async close() {}
  }
  class AudioWorkletNode {
    constructor() { this.port = audio = { close() {}, postMessage() {} }; }
    connect(dest) { assert.equal(dest, output); }
    disconnect() {}
  }
  const chrome = { runtime: { getURL: p => 'https://extension.invalid/' + p, sendMessage: async () => ({ token: 'test' }) } };
  runInNewContext(code, {
    window, chrome, document, URL, CustomEvent, Event, setTimeout, clearTimeout,
    MessageChannel, AudioContext, AudioWorkletNode, navigator: { userActivation: { isActive: true } }
  });
  await window.__gadStartAppAudio();
  try {
    await frame.onload();
    port.onmessage({ data: { type: 'ready', name: 'Test' } });
    assert.equal(handedOff, undefined);
    audio.onmessage({ data: { type: 'samples' } });
    assert.equal(handedOff, output.stream);
  } finally { window.dispatchEvent(new Event('gad:end-app-audio')); }
  assert.ok(closed);
});

function createProcessor() {
  const notices = [];
  let node;
  const input = { close() {} };
  class AudioWorkletProcessor {
    port = { postMessage: m => notices.push(m) };
  }
  runInNewContext(processor, {
    AudioWorkletProcessor,
    registerProcessor(name, Processor) {
      assert.equal(name, 'gad-app-audio');
      node = new Processor();
    }
  });
  node.port.onmessage({ ports: [input] });
  return {
    notices, node,
    push(data) { input.onmessage({ data }); },
    render() {
      const buffer = new Float32Array(128);
      assert.ok(node.process([], [[buffer]]));
      return buffer;
    }
  };
}

test('audio thread preserves split samples and consumes buffered bursts at 16 kHz', () => {
  const { notices, node, push, render } = createProcessor();
  push(Uint8Array.of(0));
  assert.equal(node.written, 0);
  push(Uint8Array.of(128, 255, 127));
  assert.deepEqual([...node.samples.slice(0, 2)], [-1, 32767 / 32768]);
  assert.deepEqual(notices, []);
  assert.ok(render().every(v => v === 0));
  const seconds = new Uint8Array(new Int16Array(48000 * 2).fill(-16384).buffer);
  for (let i = 0; i < 7; i++) {
    push(seconds);
    for (let block = 0; block < 249; block++) {
      const out = render();
      assert.ok(out.slice(1).every(v => Math.abs(v + 0.5) < 1e-5));
    }
  }
  assert.equal(node.starved, 0);
  assert.equal(node.read, 7 * 249 * 128 * 3);
  assert.equal(notices.at(-1).received, 7 * 96000 + 2);
  push(new Uint8Array(node.samples.length * 2));
  assert.equal(notices.at(-1).type, 'error');
});

test('downsampling attenuates out-of-band audio before decimation, entirely in memory', () => {
  const { push, render } = createProcessor();
  const data = Int16Array.from({ length: 24000 }, (_, i) => i % 4 === 1 ? 16384 : i % 4 === 3 ? -16384 : 0);
  push(new Uint8Array(data.buffer));
  assert.ok(render().every(v => Math.abs(v) < 0.005));
});
