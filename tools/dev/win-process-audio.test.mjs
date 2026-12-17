// Opt-in Windows live test. Plays audible tones. Turn down speakers and remove headphones first.
// Run with node tools/dev/win-process-audio.test.mjs --live-audio
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const live = process.platform === 'win32' && process.argv.includes('--live-audio');
const path = name => fileURLToPath(new URL(name, import.meta.url));

function capture(exe, args, action) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    const chunks = [];
    let status = '', count = 0, stopped = false;
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Audio helper timeout ' + status));
    }, 14000);
    function stop() {
      if (stopped) return;
      stopped = true;
      if (action === 'byte') child.stdin.write('x');
      else child.stdin.end();
    }
    child.on('error', reject);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => { status += data; });
    child.stdout.on('data', data => {
      chunks.push(data);
      count += data.length;
      if (count >= 96000 && action) stop();
    });
    if (!args.length) setTimeout(stop, 600);
    child.on('close', code => {
      clearTimeout(timeout);
      resolve({ code, status: status.trim(), pcm: Buffer.concat(chunks) });
    });
  });
}

// Estimate amplitudes in 100 ms windows, tolerating arbitrary phase and startup lag.
function amplitude(pcm, hz) {
  const values = [];
  for (let offset = 38400; offset + 9600 <= pcm.length; offset += 9600) {
    let a = 0, b = 0;
    for (let i = 0; i < 4800; ++i) {
      const sample = pcm.readInt16LE(offset + i * 2);
      const phase = i * 2 * Math.PI * hz / 48000;
      a += sample * Math.cos(phase);
      b += sample * Math.sin(phase);
    }
    values.push(Math.hypot(a, b) / 2400);
  }
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)] || 0;
}

test('Windows process loopback consent, isolation and teardown', { skip: !live }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'win-process-audio-'));
  const helper = join(dir, 'AudioCapture.exe');
  const fixture = join(dir, 'AudioFixture.exe');
  function compile(exe, ...args) {
    execFileSync(join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
      ['/nologo', '/platform:x64', '/codepage:65001', '/r:System.Drawing.dll',
       '/r:System.Windows.Forms.dll', '/out:' + exe, path('../../writer/AudioCapture.cs'), ...args],
      { stdio: 'inherit', windowsHide: true });
  }
  try {
    compile(helper);
    compile(fixture, '/main:Fixture', path('win-process-audio.fixture.cs'));
    for (const action of ['byte', 'eof']) {
      const { code, status, pcm } = await capture(helper, [], action);
      assert.equal(status, 'CANCEL');
      assert.equal(code, 0);
      assert.equal(pcm.length, 0);
    }
    const stale = await capture(fixture, ['stale']);
    assert.equal(stale.code, 1, stale.status);
    assert.match(stale.status, /^ERROR 所选应用/);
    assert.equal(stale.pcm.length, 0);
    for (const [mode, action, wanted, other] of [
      ['tree-test', 'eof', 600, 1400],
      ['reverse', 'byte', 1400, 600],
      ['exit', null, 600, 1400]
    ]) {
      const { code, status, pcm } = await capture(fixture, [mode], action);
      assert.equal(code, action ? 0 : 1, status);
      assert.match(status, action ? /^READY AudioFixture$/ : /^READY AudioFixture\r?\nERROR 所选应用已退出/);
      assert.equal(pcm.length % 2, 0);
      assert.ok(pcm.length >= 96000, 'insufficient PCM');
      const signal = amplitude(pcm, wanted), leak = amplitude(pcm, other);
      console.log({ mode, bytes: pcm.length, wanted, signal, other, leak, status });
      assert.ok(signal > 2 && leak < signal * 0.02, 'tone isolation failed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
