import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { exportConversationWithAttachments } from './local-export-attachments.mjs';
import { connectPinnedBrowser } from './local-export-pinned-browser.mjs';

const helper = new URL('../../extension/chatgpt-attachments.js', import.meta.url);
const require = createRequire(import.meta.url);
const usage = [
  '从 WebAI 归档会话和已上传文件',
  '  node tools/mobile-archive/local-export-with-attachments.mjs --port 9224 --target-id <已固定标签页 ID> --conversation-id <会话 ID> --course <课程> --output-dir <绝对目录>',
  '从已保存 JSON 归档附件声明，无需浏览器',
  '  node tools/mobile-archive/local-export-with-attachments.mjs --snapshot <快照 JSON> --course <课程> --output-dir <绝对目录>',
  '可重复提供 --local-file <本地文件绝对路径>。本地文件在与下载字节的 SHA-256 一致时才作为原件引用。'
].join('\n');

async function main() {
  const { values } = parseArgs({ options: {
    'port': { type: 'string' },
    'target-id': { type: 'string' },
    'conversation-id': { type: 'string' },
    'course': { type: 'string' },
    'output-dir': { type: 'string' },
    'snapshot': { type: 'string' },
    'local-file': { type: 'string', multiple: true, default: [] },
    'help': { type: 'boolean' }
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { course, snapshot, port, 'target-id': targetId, 'conversation-id': id, 'output-dir': outputDir, 'local-file': localFiles } = values;
  if (!course || !outputDir || !path.isAbsolute(outputDir) || localFiles.some(file => !path.isAbsolute(file))) throw new Error(usage);
  if (snapshot ? (port || targetId || id) : (!port || !targetId || !id)) throw new Error(usage);
  const { collect } = require(fileURLToPath(helper));
  let browser;
  try {
    if (!snapshot) browser = await connectPinnedBrowser({ port, targetId, helperSource: readFileSync(helper, 'utf8') });
    const payload = snapshot ? JSON.parse(readFileSync(snapshot, 'utf8')) : await browser.getConversation(id);
    if (browser && (payload?.id ?? payload?.conversation_id) !== id) throw new Error('浏览器返回的会话 ID 与指定会话不一致');
    const receipt = await exportConversationWithAttachments({ payload, course, outputDir, collect, getBytes: browser?.getBytes, localFiles });
    console.log(JSON.stringify(receipt, null, 2));
  } finally {
    browser?.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
