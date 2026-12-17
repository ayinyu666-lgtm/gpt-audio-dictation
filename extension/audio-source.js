/* Audio selected for a dictation run. Never substitute a microphone on failure. */
(() => {
  const names = { mic: '麦克风', tab: '指定标签页', system: '电脑全部声音', app: '指定应用' };
  const preference = 'gad.audioSource.v1';
  const stop = stream => stream?.getTracks().forEach(track => track.stop());
  const live = stream => stream?.getAudioTracks()[0]?.readyState === 'live';
  window.__gadCreateAudioSource = ({ onChange, onLost }) => {
    let mode = 'mic';
    let deviceId = '';
    let devices = [];
    let request = null;
    let message = '';
    let shared = null;
    let label = '';
    let micTrack = null;
    let bridge = null;
    let enumeration = 0;
    const inputs = new Set();
    // Only the choice is remembered. Browser permission and audio never persist.
    try {
      const value = JSON.parse(localStorage.getItem(preference));
      if (value && Object.hasOwn(names, value.mode)) mode = value.mode;
      if (typeof value?.deviceId === 'string') deviceId = value.deviceId;
    } catch { /* Storage is optional. */ }
    function remember() {
      try { localStorage.setItem(preference, JSON.stringify({ mode, deviceId })); } catch {}
    }
    function status() {
      const device = devices.find(item => item.deviceId === deviceId);
      const ready = !request && (mode === 'mic' ? !deviceId || !!device : !!live(shared));
      const micName = micTrack?.readyState === 'live' && micTrack.label ||
        (deviceId ? device?.label || '所选麦克风不可用' : '默认麦克风');
      return {
        mode, deviceId, devices, ready, selecting: !!request, shared: !!shared,
        label: mode === 'mic' ? micName : label || names[mode],
        message: message || (mode === 'mic' && deviceId && !device && !request
          ? '找不到所选麦克风，请刷新或重新选择。' : '')
      };
    }

    function release(reason = '') {
      const wasApp = mode === 'app' && (request || shared);
      request = null;
      const previous = shared;
      shared = null;
      label = '';
      for (const stream of inputs) stop(stream);
      inputs.clear();
      stop(previous);
      if (bridge) {
        stop(bridge.destination?.stream);
        void bridge.context.close().catch(() => {});
        bridge = null;
      }
      if (wasApp) window.dispatchEvent(new Event('gad:end-app-audio'));
      message = reason;
      onChange();
    }
    function lost(reason) {
      release(reason);
      onLost(reason);
    }
    function setMode(next) {
      if (!Object.hasOwn(names, next) || next === mode) return;
      release();
      mode = next;
      micTrack = null;
      remember();
      onChange();
      if (mode === 'mic') void refreshMics();
    }
    function setMicDevice(id) {
      if (mode !== 'mic' || request || (id !== '' && !devices.some(d => d.deviceId === id))) return;
      deviceId = id;
      micTrack = null;
      message = '';
      remember();
      onChange();
    }
    async function refreshMics(askForLabels = false) {
      const md = navigator.mediaDevices;
      if (mode !== 'mic' || !md?.enumerateDevices || request) return;
      const ticket = ++enumeration;
      const selection = {};
      if (askForLabels) {
        request = selection;
        message = '';
        onChange();
      }
      try {
        let list = await md.enumerateDevices();
        if (ticket !== enumeration || mode !== 'mic') return;
        if (askForLabels && request === selection && !list.some(d => d.kind === 'audioinput' && d.label)) {
          // A single, explicitly requested permission probe. Never keep it open.
          const probe = await md.getUserMedia({ audio: true });
          stop(probe);
          list = await md.enumerateDevices();
        }
        if (ticket !== enumeration || mode !== 'mic' || (askForLabels && request !== selection)) return;
        devices = list.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
          .map((d, index) => ({ deviceId: d.deviceId, label: d.label || '麦克风 ' + (index + 1) }));
        if (askForLabels && !devices.length) message = '没有发现其他麦克风，请检查设备和权限。';
      } catch {
        if (askForLabels && request === selection) message = '无法读取麦克风列表，请检查网站权限。';
      } finally {
        if (request === selection) request = null;
        if (ticket === enumeration && mode === 'mic') onChange();
      }
    }
    function watchMic(stream) {
      if (mode !== 'mic') return;
      const track = stream.getAudioTracks?.()[0];
      if (!track) return;
      micTrack = track;
      message = '';
      track.addEventListener('ended', () => {
        if (micTrack !== track || mode !== 'mic') return;
        micTrack = null;
        lost('麦克风连接已中断，请检查设备。');
      }, { once: true });
      if (!devices.length) void refreshMics();
      onChange();
    }
    function attach(stream, name) {
      shared = stream;
      label = name;
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (shared === stream) lost('音源已断开，请重新选择。');
        }, { once: true });
      }
    }
    async function choose() {
      if (request || !['tab', 'system'].includes(mode)) return;
      if (shared) release();
      if (!navigator.mediaDevices?.getDisplayMedia) {
        release('此浏览器无法共享系统或标签页音频。');
        return;
      }
      const selection = {};
      request = selection;
      message = '';
      onChange();
      const tab = mode === 'tab';
      const surface = tab ? 'browser' : 'monitor';
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { displaySurface: surface, frameRate: { ideal: 1, max: 1 } },
          audio: { suppressLocalAudioPlayback: false },
          systemAudio: tab ? 'exclude' : 'include',
          monitorTypeSurfaces: tab ? 'exclude' : 'include',
          windowAudio: 'exclude', surfaceSwitching: 'exclude', selfBrowserSurface: 'exclude'
        });
        if (request !== selection) { stop(stream); return; }
        const video = stream.getVideoTracks()[0];
        if (video?.getSettings().displaySurface !== surface) {
          stop(stream);
          release(tab ? '仅支持单个标签页，请选「浏览器标签页」。' : '请选择「整个屏幕」并共享系统音频。');
          return;
        }
        if (!live(stream)) {
          stop(stream);
          release('这个共享来源没有提供声音。请勾选「共享音频」后重选。');
          return;
        }
        // The picker requires video. Disable it immediately and never send it to the site.
        for (const track of stream.getVideoTracks()) track.enabled = false;
        // Edge can return an opaque web-contents-media-stream URL instead of
        // a title. Do not expose that internal identifier in the panel.
        const title = video.label?.trim();
        const tabName = title && !/^[\w-]+:\/\//.test(title) ? '标签页 · ' + title : '已共享指定标签页';
        attach(stream, tab ? tabName : names.system);
        const context = new AudioContext({ sampleRate: 16000 });
        bridge = { context };
        const destination = context.createMediaStreamDestination();
        bridge.destination = destination;
        destination.channelCount = 1;
        destination.channelCountMode = 'explicit';
        context.createMediaStreamSource(stream).connect(destination);
        await context.resume();
      } catch (error) {
        if (request !== selection) return;
        release(error?.name === 'NotAllowedError' ? '已取消共享或未获授权，请重新选择。' : '无法共享音频，请重新选择。');
      } finally {
        if (request === selection) { request = null; onChange(); }
      }
    }

    // Only the isolated panel can open the Writer connection. The native picker
    // must also receive confirmation. Page events can cancel but cannot start it.
    function appEvent(event) {
      if (mode !== 'app') return;
      if (event.type === 'gad:app-selecting' && !request && !shared) {
        request = {};
        message = '请在 Windows 窗口选择要录制的应用。';
        onChange();
      } else if (event.type === 'gad:app-ready' && request) {
        const carrier = event.target;
        if (!live(carrier?.srcObject)) { release('未收到应用音频，请重新选择。'); return; }
        event.preventDefault();
        attach(carrier.srcObject, '应用 · ' + (carrier.title || '已选择'));
        request = null;
        message = '';
        onChange();
      } else if (event.type === 'gad:app-error' && (request || shared)) {
        lost(String(event.detail || '应用音频已断开，请重新选择。'));
      }
    }
    function createInput() {
      const inputTrack = (bridge?.destination?.stream || shared)?.getAudioTracks()[0];
      if (request || !live(shared) || inputTrack?.readyState !== 'live') {
        throw new DOMException('Selected audio is no longer available', 'NotReadableError');
      }
      // Each site stops its own track after a segment. Preserve the master source.
      for (const input of inputs) if (!input.active) inputs.delete(input);
      const track = inputTrack.clone();
      const applyConstraints = track.applyConstraints.bind(track);
      track.applyConstraints = (constraints = {}) => {
        const { sampleRate, channelCount, ...others } = constraints;
        if (sampleRate !== 16000 && sampleRate != null) others.sampleRate = sampleRate;
        if (channelCount !== 1 && channelCount != null) others.channelCount = channelCount;
        return applyConstraints(others);
      };
      const input = new MediaStream([track]);
      inputs.add(input);
      return input;
    }

    navigator.mediaDevices?.addEventListener?.('devicechange', () => void refreshMics());
    return { status, setMode, setMicDevice, refreshMics, watchMic, appEvent, choose, release, createInput };
  };
})();
