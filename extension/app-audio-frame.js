/* Transfer the ports once, after authenticating the top-level user action.
 * The frame's lifetime bounds the native capture, even if the page crashes. */
(() => {
  let life;
  window.addEventListener('pagehide', () => life?.disconnect());
  window.addEventListener('message', event => {
    const [port, samples] = event.ports;
    if (life || !port || !samples || event.source !== window.parent || event.data?.type !== 'gad-app-source') return;
    const token = event.data.token;
    const fail = () => {
      port.postMessage({ type: 'error', message: '应用音频授权已失效，请重新选择。' });
      port.close();
      samples.close();
      life?.disconnect();
    };
    life = chrome.runtime.connect({ name: 'gad-app-frame' });
    life.onMessage.addListener(grant => {
      if (!grant?.valid || !navigator.serviceWorker.controller) return fail();
      try {
        navigator.serviceWorker.controller.postMessage({ type: 'gad-app-stream', token }, [port, samples]);
      } catch { fail(); }
    });
    life.postMessage({ token, origin: event.origin });
  });
})();
