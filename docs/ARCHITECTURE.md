# Architecture

## Data flow

```text
ChatGPT or Gemini page
  -> audio-source.js: source selection and segment-specific audio tracks
  -> page-hook.js: level of the selected input, automatic segmentation, page actions
  -> panel.js: floating UI, settings, durable save outbox
  -> background.js: extension service worker, loopback relay
  -> writer/writer.mjs: validated local Markdown writer
```

## Main components

### `extension/page-hook.js`

Runs in the page world. It hands the selected input to the site's dictation feature, measures that same stream, drives the recording loop and collects paired answers. Save queue metadata is persisted with one storage key per `saveId`.

### Audio input

The microphone path can request an exact input device. Tab and system capture use the browser picker and check the returned display surface before accepting audio. Each dictation segment gets its own track, leaving the authorized source alive until the run ends.

On Windows 11 the isolated panel requests a single-use grant from `app-audio-worker.js`. The extension frame redeems it in the same tab for the same site. Writer compiles `AudioCapture.cs` in a temporary directory and opens a native picker. After confirmation, Windows process loopback produces mono 48 kHz PCM for the selected process tree.

The extension service worker reads the local stream and sends samples over a private message channel to `app-audio-processor.js`. This audio worklet filters and resamples to 16 kHz independently of page timers. Its output goes only to a media stream. It stops on buffer overflow and signals the panel. Disconnecting the client ends the helper and removes temporary build files.

### `extension/panel.js`

Runs in the isolated extension world. It owns the floating panel, settings, category profiles, onboarding, writer status, retry UI, and the durable outbox containing completed answers.

### `extension/background.js`

Relays loopback HTTP calls and preserves HTTP status, retryability, and save IDs between the panel and writer.

### `writer/writer.mjs`

An optional zero-dependency local Node service. It validates paths, writes one category folder per archive, checks write completion, deduplicates save IDs, detects conflicting content, and recovers interrupted segments.

## Storage rules

- Page metadata and panel payloads use per-job keys rather than one shared array.
- The full transcript/answer payload is kept in extension storage until the writer confirms a durable write.
- The writer uses exact line markers and a content digest; it never silently replaces a different answer under the same save ID.

## Compatibility

ChatGPT page structure is not a stable public API. The page integration should be treated as a compatibility adapter and re-tested whenever button labels or message DOM nodes change.
