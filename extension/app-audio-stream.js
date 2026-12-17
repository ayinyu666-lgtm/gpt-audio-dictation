/* A private MessagePort transfers binary samples directly to the audio graph.
 * No PCM passes through JSON, the website's event loop or persistent storage. */
(() => {
  const endpoint = 'http://127.0.0.1:8799/app-audio';
  const fail = userMessage => { throw Object.assign(new Error(), { userMessage }); };
  self.gadReadAppAudio = async (port, samples, controller) => {
    try {
      await relay(port, samples, controller);
    } catch (error) {
      port.postMessage({ type: 'error', message: error.userMessage || (error.streaming
        ? '所选应用已退出或音频连接已中断，请重新选择。'
        : '无法连接应用音频，请启动新版 Windows Writer 后重试。') });
    } finally { controller.abort(); samples.close(); port.close(); }
  };

  async function relay(port, samples, controller) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'X-GAD-App-Audio': '1' },
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      fail(response.status === 404 ? '请升级并重启 Windows Writer 后再选择应用。'
        : problem?.error || '无法打开应用选择器，请检查 Windows Writer。');
    }
    const reader = response.body.getReader();
    let header = '';
    let ready = false;
    const decoder = new TextDecoder();
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read().catch(() => {
        throw Object.assign(new Error(), { streaming: ready });
      });
      if (done) fail('应用已退出或音频连接已结束，请重新选择。');
      let offset = 0;
      // A read may split a UTF-8 character or contain both the name and PCM.
      while (!ready && offset < value.length) {
        const newline = value.indexOf(10, offset);
        const end = newline < 0 ? value.length : newline + 1;
        header += decoder.decode(value.subarray(offset, end), { stream: true });
        offset = end;
        if (header.length > 4096) fail('应用音频响应无效，请更新 Windows Writer。');
        if (header === 'GAD1\n') { port.postMessage({ type: 'selecting' }); continue; }
        if (newline < 0) continue;
        if (!header.startsWith('GAD1\n')) fail('请升级 Windows Writer。');
        const result = JSON.parse(header.slice(5));
        if (result.error) fail(result.error);
        if (!result.name) fail('未选择应用。');
        port.postMessage({ type: 'ready', name: result.name });
        ready = true;
      }
      if (offset < value.length) {
        const data = value.subarray(offset);
        samples.postMessage(data, [data.buffer]);
      }
    }
  }
})();
