/* Use browser-approved audio sharing as an optional Gemini dictation input. */
(() => {
  window.__gadCreateGeminiAudioSource = ({ onChange, onLost }) => {
    let shared = null;
    let bridge = null;
    let request = null;
    let message = '';
    const inputs = new Set();

    function status() {
      return {
        selecting: request !== null,
        shared: shared !== null,
        surface: shared?.getVideoTracks()[0]?.getSettings().displaySurface || '',
        message
      };
    }

    function release(reason = '') {
      request = null;
      const previous = shared;
      shared = null;
      for (const stream of inputs) stream.getTracks().forEach((track) => track.stop());
      inputs.clear();
      previous?.getTracks().forEach((track) => track.stop());
      if (bridge) {
        bridge.destination?.stream.getTracks().forEach((track) => track.stop());
        void bridge.context.close().catch(() => {});
        bridge = null;
      }
      message = reason;
      onChange();
    }

    async function choose() {
      if (request || shared) return;
      if (!navigator.mediaDevices?.getDisplayMedia) {
        release('此浏览器无法共享系统或标签页音频。');
        return;
      }
      const selection = {};
      request = selection;
      message = '';
      onChange();
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 1, max: 1 } },
          audio: true,
          systemAudio: 'include',
          windowAudio: 'system',
          selfBrowserSurface: 'exclude'
        });
        if (request !== selection) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        shared = stream;
        const track = stream.getAudioTracks()[0];
        if (!track || track.readyState !== 'live') {
          release('这个共享来源没有提供声音。请勾选「共享音频」后重选。');
          return;
        }
        // The browser requires a video track for the picker. The extension uses audio only.
        for (const video of stream.getVideoTracks()) video.enabled = false;
        // Windows loopback is fixed at 48 kHz. Gemini's speech input requests 16 kHz mono.
        const context = new AudioContext({ sampleRate: 16000 });
        bridge = { context, destination: null };
        const destination = context.createMediaStreamDestination();
        destination.channelCount = 1;
        destination.channelCountMode = 'explicit';
        bridge.destination = destination;
        context.createMediaStreamSource(stream).connect(destination);
        for (const sharedTrack of stream.getTracks()) {
          sharedTrack.addEventListener('ended', () => {
            if (shared !== stream) return;
            release('音频共享已结束。需要时请重新选择。');
            onLost();
          }, { once: true });
        }
        await context.resume();
      } catch (error) {
        if (request !== selection) return;
        release(error?.name === 'NotAllowedError'
          ? '未共享音频。可以重选，也可以用麦克风开始。'
          : '无法共享音频（' + (error?.name || '未知错误') + '）。');
      } finally {
        if (request === selection) {
          request = null;
          onChange();
        }
      }
    }

    function createInput() {
      const inputTrack = bridge?.destination?.stream.getAudioTracks()[0];
      if (shared?.getAudioTracks()[0]?.readyState !== 'live' || inputTrack?.readyState !== 'live') {
        throw new DOMException('Shared audio has ended', 'NotReadableError');
      }
      // Gemini stops its track after each segment. Keep the browser's shared source alive.
      for (const input of inputs) {
        if (!input.active) inputs.delete(input);
      }
      const track = inputTrack.clone();
      const applyConstraints = track.applyConstraints.bind(track);
      track.applyConstraints = (constraints = {}) => {
        const { sampleRate, channelCount, ...others } = constraints;
        // Web Audio already provides these exact values. Keep native checks for other constraints.
        if (sampleRate !== 16000 && sampleRate != null) others.sampleRate = sampleRate;
        if (channelCount !== 1 && channelCount != null) others.channelCount = channelCount;
        return applyConstraints(others);
      };
      const input = new MediaStream([track]);
      inputs.add(input);
      return input;
    }

    return { status, choose, release, createInput };
  };
})();
