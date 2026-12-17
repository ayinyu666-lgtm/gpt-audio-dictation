# Security and Privacy

## Reporting

Please report a vulnerability privately through GitHub Security Advisories rather than opening a public issue with exploit details.

## Local data

The desktop extension remembers the audio mode and optional microphone device ID in the site's local storage. Sharing a tab or system audio requires a fresh browser selection. The extension disables the required video track and supplies only audio to the site's dictation feature. System audio can include notifications or other calls.

Application capture requires an explicit selection in the Windows dialog. The Writer endpoint checks the loopback host, extension origin and request header. It accepts no process ID or path from the browser. Windows includes audio from the selected process and its descendants, which may span several windows. Writer streams the samples locally and does not save raw audio. Stop sharing in the panel or from the helper's tray icon.

During dictation, enabling local archiving allows the extension to read transcripts, replies and uploaded files from the active ChatGPT conversation. Manual archiving reads the conversations selected by the user. The signed-in browser retrieves available originals from ChatGPT. The writer stores the results locally and listens only on `127.0.0.1`.

Never commit:

- Writer logs or generated Markdown archives
- Browser profiles or extension storage
- API keys, access tokens, cookies, or credentials
- Personal folder paths or private transcript content

The project is not affiliated with OpenAI. ChatGPT DOM changes may affect compatibility and should be re-tested before release.
