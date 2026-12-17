/* A website embedding the resource alone cannot open a Windows dialog or
 * receive samples. One grant per tab, bound to the calling site and frame. */
(() => {
  const sources = ['https://chatgpt.com', 'https://chat.openai.com', 'https://gemini.google.com'];
  const frameURL = chrome.runtime.getURL('app-audio-frame.html');
  const grants = new Map();
  const waiting = new Map();
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const tabId = sender?.tab?.id;
    if (sender?.id !== chrome.runtime.id || !Number.isInteger(tabId)) return;
    if (message?.type === 'gad-app-authorize' && sender.frameId === 0 && sources.includes(sender.origin)) {
      const token = crypto.randomUUID();
      grants.set(tabId, { token, origin: sender.origin, until: Date.now() + 15000 });
      respond({ token });
    }
  });
  chrome.tabs.onRemoved.addListener(id => grants.delete(id));

  // The runtime connection supplies a trusted tab ID and disconnect signal.
  // A separate pair of transferable ports carries control and binary samples.
  chrome.runtime.onConnect.addListener(life => {
    const sender = life.sender;
    const tabId = sender?.tab?.id;
    if (life.name !== 'gad-app-frame' || sender?.id !== chrome.runtime.id ||
        !Number.isInteger(tabId) || !(sender.frameId > 0) || sender.url !== frameURL) return;
    const controller = new AbortController();
    let token;
    life.onDisconnect.addListener(() => {
      waiting.delete(token);
      controller.abort();
    });
    life.onMessage.addListener(message => {
      if (token) return;
      const grant = grants.get(tabId);
      if (!grant || grant.until < Date.now() || grant.token !== message?.token || grant.origin !== message.origin) {
        life.postMessage({ valid: false });
        return;
      }
      grants.delete(tabId);
      token = grant.token;
      waiting.set(token, { controller, tabId, until: grant.until });
      life.postMessage({ valid: true });
    });
  });
  self.addEventListener('message', event => {
    if (event.source?.url !== frameURL || event.data?.type !== 'gad-app-stream') return;
    const [port, samples] = event.ports;
    const entry = waiting.get(event.data.token);
    if (!port || !samples || !entry || entry.until < Date.now()) return;
    waiting.delete(event.data.token);
    const { controller, tabId } = entry;
    // Check that the bound tab and frame are still present. Extension API
    // calls also keep the worker alive during long recordings.
    const monitor = setInterval(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab || !await self.clients.get(event.source.id)) controller.abort();
      } catch { controller.abort(); }
    }, 12000);
    void self.gadReadAppAudio(port, samples, controller).finally(() => clearInterval(monitor));
  });
})();
