/*
 * 只做三件事，都不碰页面逻辑：
 *  1. 点扩展图标 → 通知当前标签页显示/隐藏悬浮面板
 *  2. 浏览器启动时（如果开了"自动打开 ChatGPT"）确保有一个 ChatGPT 标签页
 *  3. 本地接力：把页面侧收上来的文本和运行状态转发给本地小服务；
 *     失败结果原样交回面板，由面板保留队列并按可重试状态处理
 *
 * 录音判断和点击在页面脚本里。指定 Windows 应用时由后台接收本机音频。
 */

const CHATGPT_MATCHES = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];
const WRITER_URL = 'http://127.0.0.1:8799';
if (typeof importScripts === 'function') importScripts('app-audio-stream.js', 'app-audio-worker.js');
const RECORDER_KEY = 'gadActiveRecorderTabId';
let activeRecorderTabFallback = null;

async function getActiveRecorderTabId() {
  if (chrome.storage?.session) {
    try {
      const r = await chrome.storage.session.get(RECORDER_KEY);
      return typeof r?.[RECORDER_KEY] === 'number' ? r[RECORDER_KEY] : null;
    } catch { /* fall back to memory */ }
  }
  return activeRecorderTabFallback;
}

async function setActiveRecorderTabId(tabId) {
  const next = typeof tabId === 'number' ? tabId : null;
  activeRecorderTabFallback = next;
  if (chrome.storage?.session) {
    try {
      if (next === null) await chrome.storage.session.remove(RECORDER_KEY);
      else await chrome.storage.session.set({ [RECORDER_KEY]: next });
    } catch { /* ignore */ }
  }
}

chrome.tabs?.onRemoved?.addListener((tabId) => {
  (async () => {
    const activeId = await getActiveRecorderTabId();
    if (activeId === tabId) await setActiveRecorderTabId(null);
  })();
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'togglePanel' });
  } catch {
    // 不是 ChatGPT 标签页，或内容脚本还没注入；忽略
  }
});

async function ensureChatgptTab() {
  const r = await chrome.storage.local.get('gad');
  const autoOpenTab = !!(r && r.gad && r.gad.autoOpenTab);
  if (!autoOpenTab) return;
  const tabs = await chrome.tabs.query({ url: CHATGPT_MATCHES });
  if (tabs.length) return;
  // 后台打开，不抢焦点
  await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false });
}

chrome.runtime.onStartup.addListener(() => { ensureChatgptTab(); });
chrome.runtime.onInstalled.addListener(() => { ensureChatgptTab(); });

/** 往本地落盘服务发一次请求；内容写入磁盘可能稍慢，/save 单独给足时间。 */
async function postToWriter(path, payload, timeoutMs = 6000, headers = {}) {
  try {
    const res = await fetch(WRITER_URL + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await res.json().catch(() => null);
    return { ...data, ok: res.ok && data?.ok === true, status: res.status };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// 一个监听器管多种消息：落盘转发、状态转发、探测本地服务、跨标签录音锁
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || !msg.type) return undefined;

  if (msg.type === 'claimRecorder') {
    (async () => {
      const tabId = typeof sender?.tab?.id === 'number' ? sender.tab.id : null;
      const prevId = await getActiveRecorderTabId();
      if (prevId !== null && prevId !== tabId) {
        try {
          await chrome.tabs.sendMessage(prevId, {
            type: 'yieldRecorder',
            reason: '另一标签页已开始自动听写，本页已自动停止'
          });
        } catch {
          // 旧标签页可能已关闭或刷新，忽略
        }
      }
      if (tabId !== null) await setActiveRecorderTabId(tabId);
      respond({ ok: true, previousTabId: prevId, activeTabId: tabId });
    })();
    return true;
  }

  if (msg.type === 'releaseRecorder') {
    (async () => {
      const tabId = typeof sender?.tab?.id === 'number' ? sender.tab.id : null;
      const activeId = await getActiveRecorderTabId();
      if (activeId !== null && (tabId === null || activeId === tabId)) {
        await setActiveRecorderTabId(null);
      }
      respond({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'relaySave') {
    (async () => {
      const r = await postToWriter('/save', msg.payload, 12000);
      const saveId = msg.payload?.saveId;
      const confirmed = r.ok && typeof r.file === 'string' && r.file.length > 0 && (!saveId || r.saveId === saveId);
      respond(confirmed
        ? { ok: true, file: r.file, duplicate: !!r.duplicate, saveId: r.saveId || saveId, status: r.status }
        : {
            ok: false,
            status: r.status,
            retryable: r.retryable !== false,
            code: r.code || '',
            saveId: saveId || r.saveId,
            error: r.status ? (r.error || '本地落盘服务未确认这段已写入') : '无法连接本地落盘服务，请启动 writer\\start-writer.bat'
          });
    })();
    return true;
  }

  if (msg.type === 'relayTelemetry') {
    (async () => { await postToWriter('/telemetry', msg.payload); respond({ ok: true }); })();
    return true;
  }

  if (msg.type === 'archiveWriter') {
    const paths = {
      chooseFolder: '/archive/choose-folder',
      readFolder: '/archive/read-folder',
      writeFile: '/archive/write-file',
      writeAttachment: '/archive/write-attachment'
    };
    if (!Object.hasOwn(paths, msg.action)) {
      respond({ ok: false, error: '未知的会话归档请求' });
      return false;
    }
    (async () => {
      const timeout = msg.action === 'writeAttachment' ? 90000 : 20000;
      const result = await postToWriter(paths[msg.action], msg.payload || {}, timeout, { 'x-gad-archive': '1' });
      respond(result.status ? result : { ...result, error: '无法连接本地落盘服务，请启动 writer\\start-writer.bat' });
    })();
    return true;
  }

  if (msg.type === 'writerPing') {
    (async () => {
      try {
        const res = await fetch(WRITER_URL + '/ping', { signal: AbortSignal.timeout(3000) });
        const result = await res.json();
        if (!res.ok || result?.ok !== true || result?.service !== 'gpt-auto-dictation-writer') {
          respond({ ok: false, error: '8799 端口未返回本地落盘服务状态' });
          return;
        }
        respond(result);
      } catch (e) {
        respond({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'writerChooseRoot') {
    (async () => {
      try {
        const res = await fetch(WRITER_URL + '/choose-root', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(125000)
        });
        respond({ ok: res.ok, ...(await res.json().catch(() => ({}))) });
      } catch (e) {
        respond({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'writerRootCandidates') {
    (async () => {
      try {
        const res = await fetch(WRITER_URL + '/root-candidates', { signal: AbortSignal.timeout(5000) });
        respond({ ok: res.ok, ...(await res.json().catch(() => ({}))) });
      } catch (e) {
        respond({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'writerSetRoot') {
    (async () => {
      try {
        const res = await fetch(WRITER_URL + '/set-root', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rootDir: msg.rootDir }),
          signal: AbortSignal.timeout(5000)
        });
        respond({ ok: res.ok, ...(await res.json().catch(() => ({}))) });
      } catch (e) {
        respond({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'openChatgpt') {
    (async () => {
      try {
        const tab = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: true });
        respond({ ok: true, tabId: tab && tab.id });
      } catch (e) {
        respond({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'openChatgptNew') {
    const url = msg.provider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/';
    chrome.tabs.create({ url, active: true });
    return false;
  }

  /*
   * 会话归档：把一批 Markdown 写进「下载目录/课程归档/<日期>/」。
   * 由内容脚本发起；目录选择/下载必须在扩展上下文执行（content script 里的
   * showDirectoryPicker 可能被页面策略拦截），所以放在 service worker。
   */
  if (msg.type === 'archiveDownload') {
    (async () => {
      const files = Array.isArray(msg.files) ? msg.files : [];
      const folder = String(msg.folder || '课程归档').replace(/[\\:*?"<>|]/g, '_').trim() || '课程归档';
      const dateFolder = String(msg.dateFolder || '').replace(/[\\:*?"<>|]/g, '_').trim();
      if (!files.length) { respond({ ok: false, error: '没有可保存的文件' }); return; }
      const sub = dateFolder ? folder + '/' + dateFolder + '/' : folder + '/';
      const written = [];
      for (const file of files) {
        const name = String(file && file.name || '').replace(/[\\/:*?"<>|]/g, '_').trim();
        if (!name) continue;
        const text = String(file.text == null ? '' : file.text);
        const sub2 = sub + name;
        const downloadOnce = (url) => new Promise((resolve) => {
          try {
            chrome.downloads.download({
              url,
              filename: sub2,
              conflictAction: 'uniquify',
              saveAs: false
            }, (id) => {
              if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
              else resolve({ id });
            });
          } catch (e) {
            resolve({ error: String(e.message || e) });
          }
        });
        let downloadId = { error: 'no_url' };
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
          let blobUrl = '';
          try {
            blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
            downloadId = await downloadOnce(blobUrl);
          } catch (e) {
            downloadId = { error: String(e.message || e) };
          }
          setTimeout(() => { if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch { /* 忽略 */ } } }, 60000);
        }
        if (downloadId.error) {
          // Blob 路线不可用时退回 data: URL（短文件可用）
          const dataUrl = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(text);
          downloadId = await downloadOnce(dataUrl);
        }
        if (downloadId.error) { respond({ ok: false, error: downloadId.error, written }); return; }
        written.push(name);
      }
      respond({ ok: true, dir: sub, files: written });
    })();
    return true;
  }

  /*
   * 列出「课程归档」相关的历史下载，供归档面板判断旧格式与去重。
   * chrome.downloads 只能看到下载记录，看不到磁盘上的任意文件：
   * 这里按文件名过滤，返回 name，不读内容。
   */
  if (msg.type === 'archiveListExisting') {
    (async () => {
      try {
        const items = await chrome.downloads.search({ limit: 1000, orderBy: ['-startTime'] });
        const files = (items || [])
          .map((item) => String(item.filename || '').split(/[\\/]/).pop() || '')
          .filter((name) => /\.md$/i.test(name))
          .map((name) => ({ name }));
        respond({ ok: true, files });
      } catch (e) {
        respond({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  return undefined;
});
