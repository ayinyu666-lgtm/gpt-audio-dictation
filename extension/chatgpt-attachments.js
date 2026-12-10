// Read user uploads through the signed-in ChatGPT page. Only the original bytes
// and display metadata leave this module; download URLs and credentials do not.
(() => {
  const MAX_BYTES = 32 * 1024 * 1024;
  const validFileId = (id) => typeof id === 'string' && /^file[-_][a-zA-Z0-9_-]{1,160}$/.test(id);
  const validConversationId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

  function collect(message) {
    if (message?.author?.role !== 'user' || message.metadata?.is_visually_hidden_from_conversation) return [];
    const files = new Map();
    const add = (id, name, size, mimeType) => {
      if (!validFileId(id) || files.has(id)) return;
      const length = size == null || size === '' ? null : Number(size);
      files.set(id, { id, name: typeof name === 'string' && name.trim() ? name : id,
        size: Number.isSafeInteger(length) && length >= 0 ? length : null,
        mimeType: typeof mimeType === 'string' ? mimeType : '' });
    };
    for (const file of Array.isArray(message.metadata?.attachments) ? message.metadata.attachments : []) {
      if (file) add(file.id || file.file_id, file.name || file.file_name, file.size ?? file.size_bytes, file.mime_type);
    }
    for (const part of Array.isArray(message.content?.parts) ? message.content.parts : []) {
      if (!part || !['image_asset_pointer', 'file_asset_pointer'].includes(part.content_type)) continue;
      const id = typeof part.asset_pointer === 'string' ? part.asset_pointer.replace(/^file-service:\/\//, '') : '';
      add(id, part.name || part.file_name, part.size_bytes, part.mime_type);
    }
    return [...files.values()];
  }

  function site() {
    const origin = globalThis.location?.origin;
    if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) throw Error('请在已登录的 ChatGPT 网页保存附件');
    return origin;
  }

  async function fetchJson(url, options) {
    let response;
    try { response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(60000) }); }
    catch { throw Error('无法连接 ChatGPT 读取附件信息'); }
    if (!response.ok) throw Error('ChatGPT 返回 HTTP ' + response.status);
    try { return await response.json(); } catch { throw Error('ChatGPT 未返回有效的附件信息'); }
  }

  async function accountJson(path) {
    const origin = site();
    const session = await fetchJson(origin + '/api/auth/session', { credentials: 'same-origin' });
    if (!session?.accessToken) throw Error('请先登录 ChatGPT');
    return fetchJson(origin + path, { credentials: 'same-origin', headers: { authorization: 'Bearer ' + session.accessToken } });
  }

  async function listConversation(conversationId) {
    if (!validConversationId(conversationId)) throw Error('会话编号无效');
    const data = await accountJson('/backend-api/conversation/' + encodeURIComponent(conversationId));
    if ((data.conversation_id || data.id) && (data.conversation_id || data.id) !== conversationId) throw Error('返回的会话编号不匹配');
    const rows = [], seen = new Set();
    let id = data.current_node;
    if (!id) throw Error('缺少当前会话分支');
    while (id) {
      const node = data.mapping?.[id];
      if (!node || seen.has(id)) throw Error('当前会话分支不完整');
      seen.add(id);
      const files = collect(node.message);
      if (files.length) rows.push({ messageId: node.message.id || id, createTime: node.message.create_time, files });
      id = node.parent;
    }
    return rows.reverse();
  }

  async function getBytes(file, { conversationId } = {}) {
    if (!validFileId(file?.id) || !validConversationId(conversationId)) throw Error('缺少有效的附件或会话编号');
    if (file.size != null && (!Number.isSafeInteger(file.size) || file.size < 0)) throw Error('附件大小无效');
    if (file.size > MAX_BYTES) throw Error('此附件超过 32 MiB');
    const origin = site();
    const descriptor = await accountJson('/backend-api/files/' + encodeURIComponent(file.id) + '/download');
    if (typeof descriptor.download_url !== 'string' || !descriptor.download_url) throw Error('附件原件已不可下载');
    let url;
    try { url = new URL(descriptor.download_url, origin); } catch { throw Error('附件下载地址无效'); }
    const ownOrigin = url.origin === origin;
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
        (!ownOrigin && url.hostname !== 'oaiusercontent.com' && !url.hostname.endsWith('.oaiusercontent.com'))) {
      throw Error('ChatGPT 返回了不支持的附件来源');
    }
    let response;
    try {
      response = await fetch(url.href, { credentials: ownOrigin ? 'same-origin' : 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(90000) });
    } catch { throw Error('附件下载未完成，请重试'); }
    if (!response.ok || !response.body) throw Error('附件下载失败（HTTP ' + response.status + '）');
    const declared = descriptor.file_size_bytes;
    const expected = file.size ?? (Number.isSafeInteger(declared) ? declared : null);
    if (Number(response.headers.get('content-length')) > MAX_BYTES || expected > MAX_BYTES) {
      await response.body.cancel(); throw Error('此附件超过 32 MiB');
    }
    if (/text\/html/i.test(response.headers.get('content-type') || '') &&
        !/text\/html/i.test(file.mimeType || descriptor.mime_type || '') && !/\.html?$/i.test(file.name)) {
      await response.body.cancel(); throw Error('下载返回了网页，未取得附件原件');
    }
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) { await reader.cancel(); throw Error('此附件超过 32 MiB'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    if (expected != null && size !== expected) throw Error('下载的字节数与原件大小不符');
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  }

  function toBase64(bytes) {
    const parts = [];
    // All non-final pieces contain a multiple of three bytes, hence no inner padding.
    for (let i = 0; i < bytes.length; i += 24576) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
    return parts.join('');
  }

  const api = { collect, listConversation, getBytes, toBase64 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.GadChatAttachments = api;
})();
