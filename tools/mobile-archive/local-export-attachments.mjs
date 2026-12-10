import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { collectCurrentBranchAttachments, exportConversation } from './local-export.mjs';

export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileName = name => name.replace(/[/\\]/g, '_');
const attachmentName = name => fileName(name).replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 100).replace(/[ .]+$/g, '') || 'file';

function replaceFile(file, content, replace) {
  const pending = file + '.pending-' + randomUUID();
  try {
    writeFileSync(pending, content, { flag: 'wx' });
    if (replace) renameSync(pending, file);
    else {
      try { linkSync(pending, file); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  } finally {
    try { unlinkSync(pending); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function fileMatches(file, size, hash) {
  try {
    const info = statSync(file);
    return info.isFile() && info.size === size && (!hash || sha256(readFileSync(file)) === hash);
  } catch {
    return false;
  }
}

function safeFileName(file) {
  const name = attachmentName(file);
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name) ? '_' + name : name;
}

function relativeLink(from, to) {
  return path.relative(from, to).split(path.sep)
    .map(part => encodeURIComponent(part).replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16)))
    .join('/');
}

const text = value => String(value).replace(/[\x00-\x1f\x7f]/g, ' ')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replace(/[\\`*_[\]]/g, '\\$&');

function renderList(entries, listDir, markdown) {
  const lines = ['# 会话附件', '', '[会话归档](' + relativeLink(listDir, markdown) + ')', ''];
  for (const item of entries) {
    const name = text(item.name);
    const message = '消息 ' + text(item.messageId);
    const size = item.size === null ? '' : '，' + item.size + ' 字节';
    if (item.path) {
      const source = item.status === 'local_verified' ? '已与下载字节核对，复用本地原件' : '已保存原件';
      lines.push('- [' + name + '](' + relativeLink(listDir, item.path) + ')（' + message + size + '，' + source + '）');
      continue;
    }
    const reason = {
      expired: '下载链接已失效或文件已删除',
      unavailable: '暂时无法取得原件',
      invalid_bytes: '下载字节与附件声明不符',
      too_large: '原件超过 32 MiB',
      metadata_only: '仅有快照中的附件声明'
    }[item.status];
    const candidate = item.localCandidateUnverified ? '，找到同名同尺寸本地文件，尚未核对原件字节' : '';
    lines.push('- ' + name + '（' + message + size + '，' + reason + candidate + '）');
  }
  return lines.join('\n') + '\n';
}

function readState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function archiveBlob(directory, hash, name) {
  return path.join(directory, '原件', hash, safeFileName(name));
}

function reuseSaved(directory, stateDir, item) {
  if (!item || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) ||
      item.bytes < 0 || item.bytes > MAX_ATTACHMENT_BYTES || typeof item.path !== 'string') return false;
  if (item.status === 'saved') {
    const visible = archiveBlob(directory, item.sha256, item.name);
    const legacy = path.join(stateDir, 'files', item.sha256, safeFileName(item.name));
    if (item.path !== visible && item.path !== legacy) return false;
  } else if (item.status !== 'local_verified' || !path.isAbsolute(item.path)) return false;
  return fileMatches(item.path, item.bytes, item.sha256);
}

function claimVisibleDirectory(root, markdown, claim) {
  const parent = path.join(root, '附件');
  const basename = path.basename(markdown, '.md');
  mkdirSync(parent, { recursive: true });
  if (!existsSync(claim)) {
    let n = 1;
    let directory = path.join(parent, basename);
    while (existsSync(directory)) {
      n++;
      directory = path.join(parent, basename + '（冲突' + n + '）');
    }
    replaceFile(claim, JSON.stringify({ directory }) + '\n', false);
  }
  const recorded = readState(claim).directory;
  if (typeof recorded !== 'string' || path.dirname(recorded) !== parent) throw new Error('归档附件目录记录无效');
  mkdirSync(recorded, { recursive: true });
  return recorded;
}

function updateVisibleList(directory, content, prior) {
  const newHash = sha256(content);
  if (typeof prior?.path === 'string' && path.dirname(prior.path) === directory &&
      existsSync(prior.path) && sha256(readFileSync(prior.path)) === prior.sha256) {
    if (newHash !== prior.sha256) replaceFile(prior.path, content, true);
    return { path: prior.path, sha256: newHash };
  }
  for (let n = 1; ; n++) {
    const name = n === 1 ? '附件清单.md' : '附件清单（冲突' + n + '）.md';
    const file = path.join(directory, name);
    replaceFile(file, content, false);
    if (sha256(readFileSync(file)) === newHash) return { path: file, sha256: newHash };
  }
}

async function saveAttachment(item, { directory, conversationId, getBytes, localFiles }) {
  const { id, name, size, mimeType } = item;
  if (size > MAX_ATTACHMENT_BYTES) return { ...item, status: 'too_large' };
  const candidates = localFiles.filter(file =>
    path.basename(file).toLowerCase() === fileName(name).toLowerCase() &&
    (size === null || fileMatches(file, size))
  );
  const localCandidateUnverified = size !== null && candidates.length > 0;
  if (!getBytes || !id) return { ...item, status: 'metadata_only', localCandidateUnverified };

  let bytes;
  try {
    bytes = await getBytes({ id, name, size, mimeType }, { conversationId, maxBytes: MAX_ATTACHMENT_BYTES });
  } catch (error) {
    const status = ['expired', 'too_large', 'invalid_bytes'].includes(error?.code) ? error.code : 'unavailable';
    return { ...item, status, localCandidateUnverified };
  }
  if (!(bytes instanceof Uint8Array)) return { ...item, status: 'invalid_bytes', localCandidateUnverified };
  if (bytes.length > MAX_ATTACHMENT_BYTES) return { ...item, status: 'too_large' };
  if (size !== null && bytes.length !== size) return { ...item, status: 'invalid_bytes', localCandidateUnverified };

  const hash = sha256(bytes);
  const localMatch = candidates.find(file => !path.isAbsolute(path.relative(directory, file)) && fileMatches(file, bytes.length, hash));
  if (localMatch) return { ...item, status: 'local_verified', path: localMatch, sha256: hash, bytes: bytes.length };
  const blob = archiveBlob(directory, hash, name);
  mkdirSync(path.dirname(blob), { recursive: true });
  if (!fileMatches(blob, bytes.length, hash)) {
    replaceFile(blob, bytes, false);
    if (!fileMatches(blob, bytes.length, hash)) throw new Error('已归档的附件字节不一致');
  }
  return { ...item, status: 'saved', path: blob, sha256: hash, bytes: bytes.length };
}

export async function exportConversationWithAttachments({
  payload, course, outputDir, timeZone, collect, getBytes, localFiles = []
}) {
  const receipt = exportConversation({ payload, course, outputDir, timeZone });
  const attachments = collectCurrentBranchAttachments(payload, collect);
  if (!attachments.length) return receipt;
  const root = path.resolve(outputDir);
  const stateDir = path.join(root, '.mobile-archive', 'attachments', sha256(receipt.conversationId), receipt.contentHash);
  const manifest = path.join(stateDir, 'manifest.json');
  mkdirSync(stateDir, { recursive: true });
  const directory = claimVisibleDirectory(root, receipt.paths.markdown, path.join(stateDir, 'visible-directory.json'));
  const prior = readState(manifest);
  const old = Array.isArray(prior.entries) ? prior.entries : [];
  const entries = [];
  for (const { messageId, file } of attachments) {
    const { id, name, size, mimeType } = file;
    const item = {
      messageId, id: typeof id === 'string' ? id : null,
      name: typeof name === 'string' && name.trim() ? name : '未命名附件',
      size: Number.isSafeInteger(size) && size >= 0 ? size : null,
      mimeType: typeof mimeType === 'string' ? mimeType : null
    };
    const sameAttachment = entry => ['messageId', 'id', 'name', 'size', 'mimeType'].every(key => entry[key] === item[key]);
    const saved = old.find(entry => sameAttachment(entry) && reuseSaved(directory, stateDir, entry));
    if (saved?.status === 'saved') {
      const visible = archiveBlob(directory, saved.sha256, saved.name);
      if (visible !== saved.path) {
        mkdirSync(path.dirname(visible), { recursive: true });
        try { linkSync(saved.path, visible); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (!fileMatches(visible, saved.bytes, saved.sha256)) throw new Error('已归档的附件字节不一致');
      }
      entries.push({ ...saved, path: visible });
    } else entries.push(saved ?? await saveAttachment(item, { directory, conversationId: receipt.conversationId, getBytes, localFiles }));
  }
  const list = updateVisibleList(directory, renderList(entries, directory, receipt.paths.markdown), prior.list);
  replaceFile(manifest, JSON.stringify({ conversationId: receipt.conversationId, contentHash: receipt.contentHash, list, entries }, null, 2) + '\n', true);
  return { ...receipt, paths: { ...receipt.paths, attachments: list.path, attachmentManifest: manifest },
    attachments: { declared: entries.length, originalsAvailable: entries.filter(item => item.path).length } };
}
