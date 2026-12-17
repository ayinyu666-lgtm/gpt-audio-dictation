/* Isolated panel: receive only the application the user confirmed in Windows.
 * Keep PCM private to this script. Only hand off a live, audio-only stream. */
(() => {
  let current = null;
  const emit = (type, detail) => window.dispatchEvent(new CustomEvent('gad:app-' + type, { detail }));
  function release(session, reason) {
    if (!session || session !== current) return;
    current = null;
    clearTimeout(session.timer);
    session.port?.close();
    session.processor?.port.close();
    session.processor?.disconnect();
    session.frame?.remove();
    session.output?.stream.getTracks().forEach(track => track.stop());
    if (session.context) void session.context.close().catch(() => {});
    if (reason) emit('error', reason);
  }

  window.__gadStartAppAudio = async () => {
    if (current || !navigator.userActivation?.isActive) return;
    const session = current = {};
    const watch = ms => {
      clearTimeout(session.timer);
      session.timer = setTimeout(() => release(session, '应用音频连接超时，请重新选择。'), ms);
    };
    emit('selecting');
    try {
      const context = session.context = new AudioContext({ sampleRate: 16000 });
      const output = session.output = context.createMediaStreamDestination();
      output.channelCount = 1;
      output.channelCountMode = 'explicit';
      watch(20000);
      await Promise.all([
        context.resume(),
        context.audioWorklet.addModule(chrome.runtime.getURL('app-audio-processor.js'))
      ]);
      if (session !== current) return;
      const processor = session.processor = new AudioWorkletNode(context, 'gad-app-audio', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1]
      });
      processor.onprocessorerror = () => release(session, '应用音频处理中断，请重新选择。');
      processor.connect(output);
      const samples = new MessageChannel();
      processor.port.postMessage(null, [samples.port1]);
      const frame = session.frame = document.createElement('iframe');
      // Edge can defer network and message delivery for a display:none frame
      // for seconds under load. Keep the extension transport in the viewport.
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;pointer-events:none;';
      frame.src = chrome.runtime.getURL('app-audio-frame.html');
      const channel = new MessageChannel();
      session.port = channel.port1;
      frame.onload = async () => {
        if (session !== current) return;
        try {
          if (session.loaded) throw new Error();
          session.loaded = true;
          const { token } = await chrome.runtime.sendMessage({ type: 'gad-app-authorize' });
          if (session !== current) return;
          if (!token) throw new Error();
          frame.contentWindow.postMessage({ type: 'gad-app-source', token },
            new URL(chrome.runtime.getURL('/')).origin, [channel.port2, samples.port2]);
        } catch { release(session, '应用音频授权失败，请刷新页面。'); }
      };
      processor.port.onmessage = session.port.onmessage = ({ data: packet }) => {
        if (session !== current) return;
        try {
          watch(packet.type === 'selecting' ? 160000 : 16000);
          if (packet.type === 'error') release(session, packet.message);
          if (packet.type === 'ready') session.name = packet.name;
          if (packet.type === 'samples') session.started = true;
          if (current === session && session.name && session.started) {
            const carrier = document.createElement('audio');
            carrier.title = session.name;
            session.name = '';
            carrier.srcObject = output.stream;
            // DOM references in CustomEvent.detail do not cross Chromium's
            // isolated world. Dispatch on the element and remove it immediately.
            carrier.hidden = true;
            document.documentElement.appendChild(carrier);
            try {
              const accepted = !carrier.dispatchEvent(new Event('gad:app-ready', { bubbles: true, cancelable: true }));
              if (!accepted) release(session, '网页没有接收应用音频，请刷新后重试。');
            } finally { carrier.srcObject = null; carrier.remove(); }
          }
        } catch { release(session, '无法读取所选应用的音频，请重新选择。'); }
      };
      document.documentElement.appendChild(frame);
    } catch { release(session, '无法连接应用音频，请刷新网页后重试。'); }
  };
  window.addEventListener('gad:end-app-audio', () => release(current));
  window.addEventListener('pagehide', () => release(current));
})();
