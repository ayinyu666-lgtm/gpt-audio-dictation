import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/gemini-audio-source.js', import.meta.url), 'utf8');

class Track extends EventTarget {
  readyState = 'live';
  enabled = true;
  getSettings() { return { displaySurface: 'monitor' }; }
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
  const window = {};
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
  vm.runInNewContext(code, { window, navigator: { mediaDevices: { getDisplayMedia } }, AudioContext, MediaStream: Stream, DOMException });
  const source = window.__gadCreateGeminiAudioSource({ onChange: () => changes++, onLost: () => losses++ });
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
