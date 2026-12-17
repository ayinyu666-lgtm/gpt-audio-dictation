import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/audio-source.js', import.meta.url), 'utf8');

class Track extends EventTarget {
  readyState = 'live';
  enabled = true;
  getSettings() { return { displaySurface: this.surface || 'monitor' }; }
  clone() { return new Track(); }
  async applyConstraints(value) { this.constraints = value; }
  stop() { this.readyState = 'ended'; }
}

class Stream {
  constructor(audio = [], video = []) { this.audio = audio; this.video = video; }
  getAudioTracks() { return this.audio; }
  getVideoTracks() { return this.video; }
  getTracks() { return [...this.audio, ...this.video]; }
  get active() { return this.getTracks().some((track) => track.readyState === 'live'); }
}

function setup(getDisplayMedia) {
  const window = new EventTarget();
  let changes = 0;
  let losses = 0;
  let context;
  class AudioContext {
    constructor(options) { this.sampleRate = options.sampleRate; context = this; }
    createMediaStreamDestination() { return this.destination = { stream: new Stream([new Track()]) }; }
    createMediaStreamSource(stream) { return { connect: () => { this.source = stream; } }; }
    async resume() { this.running = true; }
    async close() { this.running = false; }
  }
  const mediaDevices = { getDisplayMedia };
  vm.runInNewContext(code, { window, navigator: { mediaDevices }, AudioContext, MediaStream: Stream, DOMException, Event, CustomEvent });
  const source = window.__gadCreateAudioSource({ onChange: () => changes++, onLost: () => losses++ });
  source.setMode('system');
  return { source, get changes() { return changes; }, get losses() { return losses; }, get context() { return context; } };
}

test('Gemini receives independent mono 16 kHz streams and other constraints stay in force', async () => {
  const audio = new Track();
  const video = new Track();
  const original = new Stream([audio], [video]);
  const capture = setup(async () => original);
  await capture.source.choose();
  assert.equal(capture.source.status().shared, true);
  assert.equal(video.enabled, false);
  assert.equal(capture.context.sampleRate, 16000);
  assert.equal(capture.context.destination.channelCount, 1);
  assert.equal(capture.context.source, original);
  const first = capture.source.createInput().getAudioTracks()[0];
  await first.applyConstraints({ channelCount: 1, sampleRate: 16000, sampleSize: 16 });
  assert.deepEqual({ ...first.constraints }, { sampleSize: 16 });
  first.stop();
  const second = capture.source.createInput().getAudioTracks()[0];
  assert.notEqual(first, second);
  assert.equal(audio.readyState, 'live');
  video.dispatchEvent(new Event('ended'));
  assert.equal(capture.source.status().shared, false);
  assert.equal(capture.source.status().ready, false);
  assert.equal(capture.source.status().mode, 'system');
  assert.throws(() => capture.source.createInput());
  assert.equal(capture.losses, 1);
  assert.equal(second.readyState, 'ended');
  assert.equal(audio.readyState, 'ended');
  assert.equal(capture.context.running, false);
});

test('cancelled and video-only selections leave no resources', async () => {
  let finish;
  const video = new Track();
  const capture = setup(() => new Promise((resolve) => { finish = resolve; }));
  const pending = capture.source.choose();
  assert.equal(capture.source.status().selecting, true);
  capture.source.release();
  finish(new Stream([], [video]));
  await pending;
  assert.equal(video.readyState, 'ended');
  assert.equal(capture.source.status().shared, false);
  assert.equal(capture.context, undefined);
  const screenOnly = setup(async () => new Stream([], [new Track()]));
  await screenOnly.source.choose();
  assert.match(screenOnly.source.status().message, /没有提供声音/);
  assert.equal(screenOnly.source.status().shared, false);
});

test('tab isolation rejects a screen or window even if the browser supplies audio', async () => {
  for (const surface of ['window', 'monitor', 'browser']) {
    const audio = new Track();
    const video = Object.assign(new Track(), { surface, label: 'web-contents-media-stream://opaque' });
    const { source } = setup(async opts => {
      assert.equal(opts.systemAudio, 'exclude');
      assert.equal(opts.surfaceSwitching, 'exclude');
      return new Stream([audio], [video]);
    });
    source.setMode('tab');
    await source.choose();
    assert.equal(source.status().ready, surface === 'browser');
    assert.doesNotMatch(source.status().label, /opaque/);
    assert.equal(audio.readyState, surface === 'browser' ? 'live' : 'ended');
    source.release();
    assert.equal(source.status().mode, 'tab');
    assert.equal(source.status().ready, false);
  }
});

test('selection cancellation and mode changes cannot revive old audio or enable a different source', async () => {
  const pending = Promise.withResolvers();
  const { source } = setup(() => pending.promise);
  const selection = source.choose();
  source.setMode('app');
  const track = new Track();
  pending.resolve(new Stream([track], [new Track()]));
  await selection;
  assert.equal(track.readyState, 'ended');
  assert.equal(source.status().mode, 'app');
  assert.equal(source.status().ready, false);
  source.setMode('mic');
  assert.equal(source.status().ready, true);
});
