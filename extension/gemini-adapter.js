(() => {
  'use strict';
  if (window.__gadGeminiAdapter) return;

  const inputArea = () => document.querySelector('input-area-v2, input-area');
  const composer = () => inputArea()?.querySelector('rich-textarea .ql-editor[contenteditable="true"]') || null;
  const composerText = () => String(composer()?.innerText || '').trim();
  const userSelector = 'user-query .query-text';
  const answerSelector = 'model-response message-content';
  const micSelector = 'button.speech_dictation_mic_button, .speech_dictation_mic_button button';
  const sendSelector = '.send-button.submit button, button.send-button.submit';
  const stopSelector = '.send-button.stop button, button.send-button.stop';
  const dictationStopSelector = '.mic-button-container .send-button.stop button, .mic-button-container button.send-button.stop';

  function usable(control) {
    return !!control && !control.disabled && !control.closest('[aria-disabled="true"], [hidden]');
  }

  function button(kind) {
    const area = inputArea();
    if (!area) return null;
    switch (kind) {
      case 'dictate':
        return area.querySelector(micSelector);
      case 'finishDictation':
      case 'cancelDictate': {
        const explicitStop = area.querySelector(dictationStopSelector);
        const mic = area.querySelector(micSelector);
        return explicitStop || (mic?.getAttribute('aria-pressed') === 'true' ? mic : null);
      }
      case 'transcribeSend':
      case 'send':
        return area.querySelector(sendSelector);
      case 'stop':
        // The stop control inside the microphone container ends dictation.
        return Array.from(area.querySelectorAll(stopSelector)).find((item) => !item.closest('.mic-button-container')) || null;
      default:
        return null;
    }
  }

  function isRootUrl(value) {
    try {
      const url = new URL(value || location.href, location.href);
      return url.origin === location.origin && /^\/(?:u\/\d+\/)?app\/?$/.test(url.pathname);
    } catch {
      return false;
    }
  }

  function conversationIdFromHref(value) {
    try {
      const url = new URL(value || location.href, location.href);
      if (url.origin !== location.origin) return '';
      return /^\/(?:u\/\d+\/)?app\/([0-9a-f]{8,})\/?$/i.exec(url.pathname)?.[1] || '';
    } catch {
      return '';
    }
  }

  function openNewChat() {
    const link = Array.from(document.querySelectorAll('gem-nav-list-item a[href], a[data-test-id="new-chat-button"]'))
      .find((node) => isRootUrl(node.getAttribute('href')));
    if (link) {
      link.click();
      return true;
    }
    location.assign(location.pathname.match(/^\/u\/\d+\/app\b/)?.[0] || '/app');
    return true;
  }

  function cleanText(node) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll('button, [role="button"], svg, .cdk-visually-hidden, [hidden], [aria-hidden="true"]').forEach((item) => item.remove());
    clone.querySelectorAll('br').forEach((item) => item.replaceWith('\n'));
    clone.querySelectorAll('p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, tr').forEach((item) => item.after('\n'));
    clone.querySelectorAll('td, th').forEach((item) => item.after('\t'));
    return String(clone.textContent || '').trim();
  }

  function userText(node) {
    const lines = Array.from(node.querySelectorAll('.query-text-line'));
    return lines.length ? lines.map(cleanText).join('\n').trim() : cleanText(node);
  }

  function readArtifacts(root = document) {
    const candidates = root.querySelectorAll(
      'model-response immersive-entry-chip, model-response web-preview, model-response iframe, model-response canvas, ' +
      'model-response generated-image, model-response image-generation, model-response [data-visualization-id]'
    );
    const artifacts = [];
    for (const node of candidates) {
      // Inline Canvas wraps its preview, which in turn wraps its sandbox frame.
      if (node.parentElement.closest('immersive-entry-chip, web-preview')) continue;
      const frame = node.matches('iframe') ? node : node.querySelector('iframe');
      const rawSrc = frame?.getAttribute('src') || '';
      let kind;
      if (node.matches('immersive-entry-chip, web-preview') || rawSrc.includes('/gemini-code-immersive/')) {
        kind = 'canvas';
      } else if (node.matches('generated-image, image-generation')) {
        kind = 'image';
      } else {
        kind = 'visualization';
      }
      const titled = frame || node.querySelector('img[alt]');
      const title = (titled?.getAttribute('title') || titled?.getAttribute('alt') || node.getAttribute('aria-label') ||
        node.querySelector('.title, [class*="artifact-title"]')?.textContent || '').trim();
      const ready = frame ? !!rawSrc && rawSrc !== 'about:blank' : !node.matches('immersive-entry-chip, web-preview');
      artifacts.push({
        kind,
        title,
        ready,
        turnId: node.closest('message-content')?.id || ''
      });
    }
    return artifacts;
  }

  function answerText(node) {
    const blocks = Array.from(node.querySelectorAll('.markdown')).filter((item) => !item.parentElement.closest('.markdown'));
    const text = blocks.map((item) => {
      const clone = item.cloneNode(true);
      clone.querySelectorAll('immersive-entry-chip, web-preview, iframe').forEach((part) => part.remove());
      return cleanText(clone);
    }).filter(Boolean).join('\n\n');
    const artifacts = readArtifacts(node)
      .filter((item) => item.ready || (item.kind === 'canvas' && item.title))
      .map((item) => {
        const name = { canvas: 'Gemini Canvas', visualization: 'Gemini 可视化', image: 'Gemini 生成图片' }[item.kind];
        return item.title ? '[' + name + '：' + item.title + ']' : '[' + name + ']';
      });
    return [text, ...artifacts].filter(Boolean).join('\n\n');
  }

  function readUi() {
    const area = inputArea();
    const mic = button('dictate');
    const stopMic = button('finishDictation');
    // Native Send ends capture, waits for the last recognition result, then submits.
    const transcribing = !!area?.querySelector('.send-button.transcription-waiting');
    const recording = !!stopMic && !transcribing;
    const dictationStarting = !recording && !transcribing && !!area?.querySelector('.is-wave-transitioning');
    const generating = !!button('stop');
    return {
      hasComposer: !!composer(),
      composerText: composerText().replace(/\s+/g, ''),
      recording,
      dictationStarting,
      transcribing,
      micIdle: usable(mic) && !recording && !dictationStarting && !transcribing && !generating,
      generating
    };
  }

  function click(kind) {
    const control = button(kind);
    if (!usable(control)) return false;
    const ui = readUi();
    if (kind === 'dictate' && !ui.micIdle) return false;
    if ((kind === 'finishDictation' || kind === 'cancelDictate') && !ui.recording) return false;
    if (kind === 'transcribeSend' && !ui.recording) return false;
    if (kind === 'send' && (ui.recording || ui.transcribing || !ui.composerText || ui.generating)) return false;
    control.click();
    return true;
  }

  window.__gadGeminiAdapter = Object.freeze({
    composer,
    composerText,
    userSelector,
    answerSelector,
    userText,
    answerText,
    button,
    click,
    readUi,
    isRootUrl,
    conversationIdFromHref,
    openNewChat,
    readArtifacts
  });
})();
