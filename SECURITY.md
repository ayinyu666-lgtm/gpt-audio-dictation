# Security and Privacy

## Reporting

Please report a vulnerability privately through GitHub Security Advisories rather than opening a public issue with exploit details.

## Local data

During dictation, enabling local archiving allows the extension to read transcripts, replies and uploaded files from the active ChatGPT conversation. Manual archiving reads the conversations selected by the user. The signed-in browser retrieves available originals from ChatGPT. The writer stores the results locally and listens only on `127.0.0.1`.

Never commit:

- Writer logs or generated Markdown archives
- Browser profiles or extension storage
- API keys, access tokens, cookies, or credentials
- Personal folder paths or private transcript content

The project is not affiliated with OpenAI. ChatGPT DOM changes may affect compatibility and should be re-tested before release.
