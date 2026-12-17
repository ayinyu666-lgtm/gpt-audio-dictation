import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CAPTURE_SOURCE = fileURLToPath(new URL('./AudioCapture.cs', import.meta.url));
const HEADER = 'x-gad-app-audio';
const COMPILER_TIMEOUT_MS = 30_000;
const SELECTION_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 1_000;
const CAPTURE_FAILED = '应用音频采集已中断，请重新选择应用';

function supportsAppAudio() {
  return process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22000;
}

function childClosed(child) {
  // Node also emits close after a spawn failure or cancellation.
  child.on('error', () => {});
  return new Promise((resolve) => child.once('close', resolve));
}

async function prepareCapture(signal) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Missing Windows system directory');
  const compiler = path.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const tempRoot = path.resolve(os.tmpdir());
  const cwd = await mkdtemp(path.join(tempRoot, 'gad-app-audio-'));
  const file = path.join(cwd, 'AudioCapture.exe');
  const dispose = async () => {
    if (path.dirname(cwd) === tempRoot) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  };

  try {
    signal.throwIfAborted();
    const child = spawn(compiler, [
      '/nologo', '/noconfig', '/codepage:65001', '/target:winexe', '/platform:x64',
      '/reference:System.dll', '/reference:System.Core.dll',
      '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
      '/out:' + file, CAPTURE_SOURCE
    ], {
      cwd, windowsHide: true, stdio: 'ignore',
      signal: AbortSignal.any([signal, AbortSignal.timeout(COMPILER_TIMEOUT_MS)])
    });
    if (await childClosed(child) !== 0) throw new Error('Audio helper build failed');
    return { file, cwd, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function spawnCapture({ file, cwd }) {
  // This is a GUI executable. SW_HIDE also suppresses its first consent dialog.
  return spawn(file, [], { cwd, windowsHide: false, stdio: ['pipe', 'pipe', 'pipe'] });
}

function sendJson(res, status, headers, error) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error }));
}

function protocolLine(message) {
  return JSON.stringify(message) + '\n';
}

async function forwardCapture(child, res, signal, selectionTimeoutMs, stopTimeoutMs) {
  const closed = childClosed(child);
  let streaming = false;
  let stopping = false;
  let stopTimer;
  let pending = '';

  const selectionTimer = setTimeout(() => fail('选择应用已超时，请重试'), selectionTimeoutMs);
  selectionTimer.unref();

  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(selectionTimer);
    child.stdin.end();
    stopTimer = setTimeout(() => child.kill(), stopTimeoutMs);
    stopTimer.unref();
  }

  function fail(error) {
    if (!res.destroyed && !res.writableEnded) {
      if (streaming) res.destroy();
      else res.end(protocolLine({ error }));
    }
    stop();
  }

  function handleLine(line) {
    if (line === 'CANCEL') return fail('已取消选择应用');
    if (line.startsWith('ERROR ')) {
      const error = line.slice(6).trim();
      // The helper reports a public reason in Chinese. Keep raw diagnostics and paths local.
      const safeReason = error.length <= 256 && /\p{Script=Han}/u.test(error) &&
        /^[\p{Script=Han}a-z0-9 .，。！、？：；（）()＋+\-]+$/iu.test(error);
      return fail(safeReason ? error : CAPTURE_FAILED);
    }
    if (!streaming && line.startsWith('READY ')) {
      const name = line.slice(6).trim();
      if (!name || name.length > 256 || /[\x00-\x1f\x7f/\\]/.test(name)) return fail(CAPTURE_FAILED);
      streaming = true;
      clearTimeout(selectionTimer);
      res.write(protocolLine({ name }));
      // Preserve backpressure and keep response EOF under the process lifecycle's control.
      child.stdout.pipe(res, { end: false });
    }
  }

  child.stdin.on('error', () => {});
  child.stdout.on('error', () => fail(CAPTURE_FAILED));
  child.stderr.on('error', () => fail(CAPTURE_FAILED));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => {
    pending += text;
    while (!stopping) {
      const newline = pending.indexOf('\n');
      if (newline > 1024 || (newline < 0 && pending.length > 1024)) return fail(CAPTURE_FAILED);
      if (newline < 0) return;
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      handleLine(line);
    }
    pending = '';
  });

  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  await closed;
  fail(CAPTURE_FAILED);
  clearTimeout(stopTimer);
  signal.removeEventListener('abort', stop);
}

export function createAppAudioHandler({
  isSupported = supportsAppAudio,
  prepare = prepareCapture,
  start = spawnCapture,
  selectionTimeoutMs = SELECTION_TIMEOUT_MS,
  stopTimeoutMs = STOP_TIMEOUT_MS
} = {}) {
  let busy = false;
  return async function handleAppAudio(req, res, extensionOrigin) {
    if (res.destroyed) return;
    const headers = { 'cache-control': 'no-store', 'vary': 'Origin' };
    const origin = req.headers.origin;
    if (!extensionOrigin.test(origin) || req.headersDistinct.host?.length !== 1 ||
        req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
      return sendJson(res, 403, headers, '请从转录扩展选择应用音频');
    }

    headers['access-control-allow-origin'] = origin;
    if (req.url !== '/app-audio' || req.headers['transfer-encoding'] !== undefined ||
        ![undefined, '0'].includes(req.headers['content-length'])) {
      return sendJson(res, 400, headers, '应用音频请求不能携带参数');
    }
    if (req.method === 'OPTIONS') {
      if (req.headers['access-control-request-method'] !== 'POST' ||
          req.headers['access-control-request-headers']?.toLowerCase().trim() !== HEADER) {
        return sendJson(res, 403, headers, '应用音频预检请求无效');
      }
      res.writeHead(204, {
        ...headers,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': HEADER,
        'vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers'
      });
      return res.end();
    }
    if (req.method !== 'POST' || req.headers[HEADER] !== '1') {
      return sendJson(res, 403, headers, '请从转录扩展选择应用音频');
    }
    if (!isSupported()) return sendJson(res, 501, headers, '选取应用音频需要 Windows 11');
    if (busy) return sendJson(res, 409, headers, '已有应用音频正在等待选择或采集，请先停止');

    busy = true;
    const controller = new AbortController();
    const stop = () => controller.abort();
    res.once('close', stop);
    let prepared;
    try {
      res.writeHead(200, { ...headers, 'content-type': 'application/octet-stream' });
      res.flushHeaders();
      res.write('GAD1\n');
      prepared = await prepare(controller.signal);
      if (!controller.signal.aborted) {
        await forwardCapture(start(prepared), res, controller.signal, selectionTimeoutMs, stopTimeoutMs);
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) {
        const error = prepared ? CAPTURE_FAILED : '无法编译应用音频组件，请检查本地 Writer 安装';
        res.end(protocolLine({ error }));
      }
    } finally {
      try { await prepared?.dispose(); }
      finally {
        res.removeListener('close', stop);
        busy = false;
      }
    }
  };
}

export const handleAppAudio = createAppAudioHandler();
