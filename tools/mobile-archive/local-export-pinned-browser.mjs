import { MAX_ATTACHMENT_BYTES } from './local-export-attachments.mjs';

const origin = 'https://chatgpt.com';
const chunkSize = 192 * 1024;
const failure = (message, code) => Object.assign(new Error(message), { code });
const isChatgpt = url => URL.canParse(url) && new URL(url).origin === origin;

export async function connectPinnedBrowser({ port, targetId, helperSource, fetchTargets = fetch, Socket = WebSocket }) {
  if (Number(port) !== 9224 || !/^[a-f0-9]{32}$/i.test(targetId ?? '')) {
    throw new Error('必须明确指定 WebAI 的 9224 端口和已固定标签页 target ID');
  }
  const targetsResponse = await fetchTargets('http://127.0.0.1:9224/json/list', { signal: AbortSignal.timeout(5000) });
  if (!targetsResponse.ok) throw new Error('无法读取 WebAI 标签页列表');
  const targets = await targetsResponse.json();
  const target = targets.find(page => page.id === targetId && page.type === 'page');
  if (!target || !isChatgpt(target.url)) throw new Error('指定的 WebAI 标签页须位于 chatgpt.com');
  const socket = new Socket('ws://127.0.0.1:9224/devtools/page/' + target.id);
  let serial = 0;
  const requests = new Map();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('WebAI 连接超时')); }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('无法连接指定 WebAI 标签页')); }, { once: true });
  });
  socket.addEventListener('close', () => {
    for (const { reject, timer } of requests.values()) {
      clearTimeout(timer);
      reject(new Error('指定 WebAI 标签页的连接已关闭'));
    }
    requests.clear();
  });
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data);
    const request = requests.get(response.id);
    if (!request) return;
    clearTimeout(request.timer);
    requests.delete(response.id);
    if (response.error) request.reject(new Error('WebAI 页面读取失败'));
    else request.resolve(response.result);
  });
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (socket.readyState !== 1) return reject(new Error('指定 WebAI 标签页的连接已关闭'));
      const id = ++serial;
      const timer = setTimeout(() => { requests.delete(id); reject(new Error('WebAI 页面读取超时')); }, 60000);
      requests.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  try {
    const { frameTree: { frame } } = await call('Page.getFrameTree');
    if (!isChatgpt(frame.url)) throw new Error('WebAI 标签页来源已变化');
    const { executionContextId } = await call('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'gad-local-attachment-archive' });
    async function run(body) {
      const expression = '(async () => { if (location.origin !== "https://chatgpt.com") throw new Error(); ' + body + ' })()';
      const result = await call('Runtime.evaluate', { contextId: executionContextId, expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error('WebAI 标签页读取失败或页面已离开');
      return result.result.value;
    }
    await run(helperSource + '\nif (typeof window.GadChatAttachments?.getBytes !== "function") throw new Error();');
    return {
      async getConversation(id) {
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error('会话 ID 无效');
        return run([
          'const sessionResponse = await fetch("/api/auth/session", { credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(55000) });',
          'if (!sessionResponse.ok) throw new Error();',
          'const session = await sessionResponse.json();',
          'if (!session.accessToken) throw new Error();',
          'const response = await fetch("/backend-api/conversation/" + ' + JSON.stringify(id) + ', { credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(55000), headers: { Authorization: "Bearer " + session.accessToken } });',
          'if (!response.ok) throw new Error();',
          'return response.json();'
        ].join('\n'));
      },
      async getBytes(file, { conversationId }) {
        try {
          const result = await run([
            'try {',
            'const bytes = await window.GadChatAttachments.getBytes(' + JSON.stringify(file) + ', ' +
              JSON.stringify({ conversationId, maxBytes: MAX_ATTACHMENT_BYTES }) + ');',
            'if (!(bytes instanceof Uint8Array)) return { code: "invalid_bytes" };',
            'if (bytes.length > ' + MAX_ATTACHMENT_BYTES + ') return { code: "too_large" };',
            'globalThis.__gadLocalAttachmentBytes = bytes;',
            'return { length: bytes.length };',
            '} catch (error) {',
            '  const message = String(error?.message ?? "");',
            '  if (["expired", "not_found", "file_not_found", "download_expired"].includes(error?.code) || [404, 410].includes(error?.status) || /HTTP (?:404|410)\\b|附件原件已不可下载|附件下载失败（HTTP 403）/.test(message)) return { code: "expired" };',
            '  if (error?.code === "too_large" || /超过 32 MiB/.test(message)) return { code: "too_large" };',
            '  if (error?.code === "invalid_bytes" || /下载的字节数与原件大小不符|下载返回了网页/.test(message)) return { code: "invalid_bytes" };',
            '  return { code: "unavailable" };',
            '}'
          ].join('\n'));
          if (!Number.isSafeInteger(result?.length)) {
            const code = ['expired', 'too_large', 'invalid_bytes'].includes(result?.code) ? result.code : 'unavailable';
            throw failure('无法从网页取得附件原件', code);
          }
          if (result.length < 0 || result.length > MAX_ATTACHMENT_BYTES) throw failure('附件超过 32 MiB', 'too_large');
          const bytes = Buffer.alloc(result.length);
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const length = Math.min(chunkSize, bytes.length - offset);
            const base64 = await run([
              'let binary = "";',
              'const data = globalThis.__gadLocalAttachmentBytes.subarray(' + offset + ', ' + (offset + length) + ');',
              'for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));',
              'return btoa(binary);'
            ].join('\n'));
            const chunk = typeof base64 === 'string' ? Buffer.from(base64, 'base64') : null;
            if (chunk?.length !== length) {
              throw failure('附件传输字节不完整', 'invalid_bytes');
            }
            chunk.copy(bytes, offset);
          }
          return bytes;
        } finally {
          await run('delete globalThis.__gadLocalAttachmentBytes;').catch(() => {});
        }
      },
      close() { socket.close(); }
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}
