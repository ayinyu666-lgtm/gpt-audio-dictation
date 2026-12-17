# Changelog

## 1.6.0 - 2026-12-17

- Added the same audio source selector to ChatGPT and Gemini on desktop. Choose a microphone, all computer audio, one browser tab or a Windows application.
- Added a Windows 11 application picker to Writer. Each session requires explicit confirmation. Audio from the selected process and its children streams locally to the extension without being written to a file.
- Kept the selected source across dictation segments. The extension stops when sharing ends and never switches to a microphone on failure. Tab selection rejects a screen or window even if the browser supplies audio.
- Show the current source in both panel sizes. Live level readings are available under calibration.
- Upgrade the Windows package and restart Writer to use app capture. Keep your existing `writer/config.json`. Android remains at 0.9.12.

## 1.5.4 - 2026-12-10

- Fixed missing desktop transcripts in long ChatGPT conversations. The extension tracks the submitted message by its ID so it can save the matching reply when older turns scroll out of the page.
- Preserved paragraph breaks and lists in saved ChatGPT replies.
- Added local archiving for files uploaded to ChatGPT, including PDF documents, spreadsheets and images. A local link identifies each saved original. Missing originals are reported separately from the transcript.

## 1.5.3 - 2026-12-03

- Fixed desktop live transcript saving and DOM archive fallback after ChatGPT's web DOM overhaul removed `MarkdownRoot` and `.markdown`:
  - `extension/page-hook.js`: extract assistant answers via priority selectors (`[data-response-body]` first, with fallbacks to `[class*="MarkdownRoot"]`, `[data-message-author-role="assistant"] .markdown`, `[data-chatgpt-assistant-response]`, and `[data-message-author-role="assistant"]`) and strip `.sr-only`, `[data-conversation-role]`, and `[data-markdown-copy="exclude"]` wrapper artifacts.
  - `extension/page-hook.js`: expanded generating-state detection in `processSaveQueue()` (`停止生成` / `停止流式传输` / `Stop generating` / `Stop streaming` / `[data-testid="stop-button"]`).
  - `extension/archive-import.js`: updated `scrapeVisibleConversation()` and `readVisibleNamingMessage()` fallback to pair new-DOM user/assistant elements in document order instead of relying solely on removed `MarkdownRoot` classes.

## 1.5.2 - 2026-12-03

- Fixed desktop extension session binding across tabs and slow conversation creation:
  - Enforced a single active recorder tab via the background service worker, automatically stopping an earlier recording tab when another tab starts dictation.
  - Extended the post-submit route allocation grace window to 30 seconds, supported Project / Custom-GPT routes (`/g/.../project` -> `/g/.../c/<id>`), and preserved dictation when provisional IDs promote via `pushState`.
  - Restricted button matching to strictly interactable elements inside the active composer form first, widened Send button aria-label matching, eliminated overlapping watchdog loop re-entry during slow finalization, and scoped pending `/` archive jobs to their originating tab session.
- Updated the Android assistant (`0.9.12`) for the redesigned ChatGPT mobile UI:
  - Recognized new-chat greeting text, `contentDescription` composer placeholders on non-editable sibling nodes, and response action controls (`复制` / `赞` / `踩` / `朗读` / `Copy` etc.) when top chat tabs and suggestion rows are absent.
  - Updated geometric send-button detection for pill-style full-width composer bars where the right action slot overlaps the `EditText` border slightly.
  - Bounded on-device JSONL diagnostic log retention (`MAX_KEEP_FILES = 12`) to prevent unbounded disk growth.
- Included the Android Gemini reliability improvements (`0.9.10` - `0.9.11`):
  - Auto-submit settled Gemini voice drafts left in the composer (such as after native 8-second silence stop) and immediately resume recording.
  - Prefer direct `ACTION_CLICK` on clickable Compose wrappers inside Gemini controls, refresh contradictory accessibility trees, count only dispatched microphone actions toward startup retries, and guard against stale touch classification and lingering transition stalls.
- Included `tools/launch.ps1` and `tools/launch-messages.txt` in the Windows release package and updated launcher extension detection for both directory names.

## 1.5.1 - 2026-11-30

- Improved Gemini control targeting on Android and added a check that recording has started when the assistant starts the next segment.
- Preserved unsent Gemini drafts on Android and resumed dictation after the user sends or clears the draft.
- Kept the Android floating control visible during brief Gemini interface transitions and after an automatic pause while Gemini remains in the foreground.
- Updated Gemini's default new-conversation instructions on Android and web to request short translation paragraphs and sparing use of bold. This formatting change keeps the existing sending rules and timing.

## 1.5.0

- Added Gemini web dictation with editable conversation instructions and references to Canvas in Markdown archives.
- Added optional Windows system or tab audio sharing for Gemini web dictation.
- Added native Gemini support to the Android assistant. It sends setup instructions in a new chat, records, submits at the configured duration, and starts the next segment.
- Restricted Android overlay and status notifications to active use. Stopping the assistant also stops screen sharing.
- Fixed ChatGPT recording startup across new-chat redirects and made local archive writes recover after the writer is restarted.

## 1.4.0 - 2026-11-16

- Added the Android dictation assistant source, host tests, and an installable APK.
- Added the browser conversation-archive section and its local Markdown/ZIP export path.
- Added the `mobile-archive` tool for validated, immutable local snapshots from exported conversations.
- Added phone installation, permissions, privacy, test, and build documentation with portable paths.
- Kept internal classroom validation records and machine-specific test artifacts out of the public package.

## 1.3.2 - 2026-10-22

- Fixed a corrupted subfolder name (a pasted prompt containing `/`) silently failing every archive write with `invalid_subdir`.
- Sanitised the subfolder name on load and on edit, and in the page hook before it reaches the writer.
- Made the save chip clickable when archiving is off, so it turns saving back on instead of only reporting the state.

## 1.3.1 - 2026-10-21

- Fixed the new-conversation prompt sometimes being sent a turn late, and sometimes being sent twice in a row.
- Sent the prompt before the first recording starts, including when the session opens on the blank new-chat page.
- Stopped the extension from auto-starting recording for people upgrading from a version whose stored settings already had it on.

## 1.3.0 - 2026-10-21

- Added automatic detection of the ChatGPT context-limit banner and an automatic jump to a new conversation when it appears.
- Rescued the in-progress segment before switching conversations instead of discarding it silently.
- Started a fresh archive file and reset segment numbering after following a new conversation, so new content no longer lands in the old file.
- Frozen archive jobs belonging to the previous conversation instead of letting them spin forever in the queue.
- Added an editable new-conversation prompt that asks ChatGPT to recall the task requirements from its own memory.
- Marked injected prompt turns so they are never archived as transcript segments.
- Added a per-course subdirectory field: empty means files go straight into the course folder.
- Added a course-to-folder alias map so one course with two names keeps a single folder.
- Rebuilt the archive destination flow into root directory, subdirectory, and course, with a full path preview.
- Changed the default so the extension no longer starts recording on its own; press start to begin.
- Followed the new ChatGPT dictation buttons: recording now ends with "发送" instead of the removed "转录并发送".
- Treated "停止听写" as discard rather than finish, and recognized the transient "正在完成听写" state.
- Waited for the composer to actually clear before judging a send, since the new UI keeps the text in the box for a while after clicking 发送.
- Made the lowest aggressiveness setting at least three times more conservative while leaving the top end unchanged.
- Skipped disabled buttons when clicking, so the extension no longer blind-clicks the dictation button while ChatGPT is still generating.
- Started the next recording as soon as the dictation button re-enables instead of waiting out a fixed two-second backoff.
- Measured the send-to-next-recording gap: the button re-enables exactly when generation ends and recording starts about half a second later.

## 1.2.1 - 2026-10-20

- Fixed long ChatGPT conversations where DOM virtualization removed older turns and blocked every pending archive job.
- Matched pending segments by exact and punctuation-insensitive transcript fingerprints instead of global message ordinals.
- Prevented one unmatched segment from blocking unrelated ready segments in the same save queue.
- Added recovery for recent segments when both fingerprints differ slightly from the rendered user message.
- Added a panel action to clear permanently unmatchable blocked records after the content has already been archived by another path.
- Added a development utility to append only newer conversation turns from an exported conversation.
- Removed the temporary category override mechanism and its expired configuration.
- Improved development probe output handling for long multilingual text.

## 1.2.0 - 2026-10-17

- Generalized the project from a classroom/translation utility into a ChatGPT audio dictation and local archive extension.
- Added reliable per-segment pairing between the user's transcript and the following GPT answer.
- Frozen the selected category at segment start so late category changes cannot redirect old segments.
- Added per-job browser queue persistence, retry/backoff, blocked-state recovery, and manual category assignment.
- Added local writer integrity checks, content digests, duplicate detection, partial-write recovery, and conflict protection.
- Added Windows-first folder selection, write probes, configuration recovery, and clearer startup behavior.
- Added Chinese, German, and English onboarding copy.
- Added reproducible syntax checks and release packaging.

## 1.1.0

- Added the initial floating panel, adaptive recording loop, local writer, and Windows launchers.
