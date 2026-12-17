import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createAppAudioHandler } from '../../writer/app-audio.mjs';

const origin = `chrome-extension://${'a'.repeat(32)}`;
const extensionHeaders = { origin, 'x-gad-app-audio': '1' };
const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/;
const pcm = Buffer.from([0, 0, 255, 127, 0, 128]);

async function fixture(t, options = {}) {
  const disposed = Promise.withResolvers();
  const childExited = Promise.withResolvers();
  let started = 0;
  const handle = createAppAudioHandler({
    isSupported: () => true,
    prepare: async () => ({ dispose: disposed.resolve }),
    start: () => {
      started += 1;
      const child = spawn(process.execPath, ['-e', options.script ?? 'process.stderr.write("CANCEL\\n");'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      });
      child.once('close', (code, signal) => childExited.resolve({ code, signal }));
      return child;
    },
    ...options.handler
  });
  const server = createServer((req, res) => handle(req, res, extensionOrigin).catch((error) => res.destroy(error)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  function call({ pathname = '/app-audio', method = 'POST', headers = extensionHeaders, body } = {}) {
    const response = Promise.withResolvers();
    const req = request({ host: '127.0.0.1', port, path: pathname, method, headers }, response.resolve);
    req.once('error', response.reject);
    req.end(body);
    return { req, response: response.promise };
  }
  return { call, port, disposed: disposed.promise, childExited: childExited.promise, started: () => started };
}

async function readAll(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function readStream(response) {
  const iterator = response[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  return async function readBytes(size) {
    while (buffer.length < size) {
      const { value, done } = await iterator.next();
      assert.equal(done, false, 'stream ended early');
      buffer = Buffer.concat([buffer, value]);
    }
    const bytes = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return bytes;
  };
}

test('requires extension origin, exact Host, explicit header, and a request without parameters', async (t) => {
  const { call, port, started } = await fixture(t);
  for (const headers of [
    {}, { 'x-gad-app-audio': '1' }, { origin: 'null', 'x-gad-app-audio': '1' },
    { origin: 'https://chatgpt.com', 'x-gad-app-audio': '1' },
    { origin: 'https://gemini.google.com', 'x-gad-app-audio': '1' },
    { ...extensionHeaders, origin: origin + '.example' },
    { ...extensionHeaders, host: `localhost:${port}` },
    { ...extensionHeaders, host: `127.0.0.1:${port + 1}` },
    ['Host', `127.0.0.1:${port}`, 'Host', 'example.org', 'Origin', origin, 'X-GAD-App-Audio', '1']
  ]) {
    const res = await call({ headers }).response;
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.match(JSON.parse(await readAll(res)).error, /转录扩展/);
  }
  for (const options of [
    { headers: { origin } }, { headers: { ...extensionHeaders, 'x-gad-app-audio': ['1', '1'] } },
    { method: 'GET' }
  ]) {
    const res = await call(options).response;
    assert.equal(res.statusCode, 403);
    await readAll(res);
  }
  for (const options of [
    { pathname: '/app-audio?pid=1' }, { pathname: '/ignore/../app-audio' },
    { pathname: `http://127.0.0.1:${port}/app-audio` },
    { body: '{"pid":1}' }, { body: '1', headers: { ...extensionHeaders, 'content-length': '1' } }
  ]) {
    const res = await call(options).response;
    assert.equal(res.statusCode, 400);
    await readAll(res);
  }
  assert.equal(started(), 0);
});

test('preflight grants the extension header only for the exact POST', async (t) => {
  const { call, started } = await fixture(t);
  const headers = {
    origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'X-Gad-App-Audio'
  };
  const allowed = await call({ method: 'OPTIONS', headers }).response;
  assert.equal(allowed.statusCode, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], origin);
  assert.equal(allowed.headers['access-control-allow-headers'], 'x-gad-app-audio');
  assert.equal(await readAll(allowed), '');
  for (const denied of [
    { origin: 'https://chatgpt.com' },
    { 'access-control-request-method': 'GET' },
    { 'access-control-request-headers': 'x-gad-app-audio, x-gad-archive' }
  ]) {
    const res = await call({ method: 'OPTIONS', headers: { ...headers, ...denied } }).response;
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['access-control-allow-headers'], undefined);
    await readAll(res);
  }
  assert.equal(started(), 0);
});

test('sends stream magic during preparation, then UTF-8 application name and unmodified PCM', { timeout: 10_000 }, async (t) => {
  const allowPrepare = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const name = '音乐播放器 🎵';
  const { call, childExited } = await fixture(t, {
    handler: {
      prepare: async (signal) => {
        await Promise.race([allowPrepare.promise, once(signal, 'abort')]);
        return { dispose: disposed.resolve };
      }
    },
    script: `
      const ready = Buffer.from(${JSON.stringify(`READY ${name}\r\n`)});
      process.stderr.write(ready.subarray(0, 7));
      setTimeout(() => {
        process.stderr.write(ready.subarray(7));
        process.stdout.write(Buffer.from(${JSON.stringify([...pcm])}));
      }, 30);
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(23));
    `
  });
  const { req, response } = call();
  const res = await response;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/octet-stream');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['access-control-allow-origin'], origin);
  const read = readStream(res);
  assert.equal((await read(5)).toString(), 'GAD1\n');

  const busy = await call().response;
  assert.equal(busy.statusCode, 409);
  assert.match(JSON.parse(await readAll(busy)).error, /已有应用音频/);
  allowPrepare.resolve();
  const nameLine = Buffer.from(JSON.stringify({ name }) + '\n');
  assert.deepEqual(await read(nameLine.length), nameLine);
  assert.deepEqual(await read(pcm.length), pcm);
  req.destroy();
  assert.deepEqual(await childExited, { code: 23, signal: null });
  await disposed.promise;
});

test('returns cancellation and releases the endpoint for another request', { timeout: 10_000 }, async (t) => {
  const { call, disposed, started } = await fixture(t);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await call().response;
    assert.equal(res.statusCode, 200);
    assert.equal(await readAll(res), 'GAD1\n{"error":"已取消选择应用"}\n');
    await disposed;
  }
  assert.equal(started(), 2);
});

test('fails unsupported platforms before opening a stream and hides build failure diagnostics', async (t) => {
  const unsupported = await fixture(t, { handler: { isSupported: () => false } });
  const denied = await unsupported.call().response;
  assert.equal(denied.statusCode, 501);
  assert.match(await readAll(denied), /Windows 11/);
  assert.equal(unsupported.started(), 0);

  const badBuild = await fixture(t, { handler: {
    prepare: async () => { throw new Error('Failure in C:\\test-fixture\\secret\\AudioCapture.cs'); }
  } });
  const res = await badBuild.call().response;
  assert.equal(res.statusCode, 200);
  assert.equal(await readAll(res), 'GAD1\n{"error":"无法编译应用音频组件，请检查本地 Writer 安装"}\n');
  assert.equal(badBuild.started(), 0);
});

test('reports safe helper errors and replaces diagnostics that include paths', async (t) => {
  for (const [reason, expected] of [
    ['所选应用已退出，请重新选择', '所选应用已退出，请重新选择'],
    ['无法访问 C:\\test-fixture\\secret\\file', '应用音频采集已中断，请重新选择应用']
  ]) {
    const { call, disposed } = await fixture(t, {
      script: `process.stderr.write(${JSON.stringify(`ERROR ${reason}\n`)});`
    });
    assert.equal(await readAll(await call().response), `GAD1\n${JSON.stringify({ error: expected })}\n`);
    await disposed;
  }
});

test('selection timeout kills a helper that ignores EOF', { timeout: 10_000 }, async (t) => {
  const { call, childExited, disposed } = await fixture(t, {
    handler: { selectionTimeoutMs: 200, stopTimeoutMs: 100 },
    script: 'setInterval(() => {}, 1000);'
  });
  const res = await call().response;
  assert.equal(await readAll(res), 'GAD1\n{"error":"选择应用已超时，请重试"}\n');
  assert.equal((await childExited).signal, 'SIGTERM');
  await disposed;
});

test('client disconnect aborts preparation and does not start the helper', { timeout: 10_000 }, async (t) => {
  const aborted = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const { call, started } = await fixture(t, { handler: {
    prepare: async (signal) => {
      await once(signal, 'abort');
      aborted.resolve();
      return { dispose: disposed.resolve };
    }
  } });
  const { req, response } = call();
  const read = readStream(await response);
  assert.equal((await read(5)).toString(), 'GAD1\n');
  req.destroy();
  await aborted.promise;
  await disposed.promise;
  assert.equal(started(), 0);
});

test('unexpected helper exit after readiness disconnects the PCM response', { timeout: 10_000 }, async (t) => {
  const { call, disposed } = await fixture(t, {
    script: `
      process.stderr.write('READY Test\\n');
      process.stdout.write(Buffer.from([0, 1]));
      setTimeout(() => process.exit(1), 100);
    `
  });
  const res = await call().response;
  const read = readStream(res);
  const prefix = Buffer.from('GAD1\n{"name":"Test"}\n');
  assert.deepEqual(await read(prefix.length), prefix);
  assert.deepEqual(await read(2), Buffer.from([0, 1]));
  await assert.rejects(() => read(1), { code: 'ECONNRESET' });
  await disposed;
});
