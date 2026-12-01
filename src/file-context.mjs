/**
 * 本地文本文件安全读取与上下文拼装模块。
 * 用于 magpie_ask 与 magpie_review_files 工具，严格限制文件数量、单文件与总大小，并拒绝二进制文件。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** 默认安全限制常量 */
export const DEFAULT_FILE_LIMITS = Object.freeze({
  maxFiles: 20,
  maxFileBytes: 128 * 1024, // 单文件最大 128 KB
  maxTotalBytes: 512 * 1024, // 单次请求总文件最大 512 KB
});

/**
 * 判断字节缓冲区是否包含明显的二进制特征（前 8KB 内出现 NUL 字节）。
 * @param {Buffer} buffer 文件原始字节
 * @returns {boolean} 是否疑似二进制文件
 */
function looksLikeBinary(buffer) {
  const sampleLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * 根据文件扩展名推断 Markdown 代码块语言标签，便于下游模型理解语法。
 * @param {string} filePath 文件路径
 * @returns {string} 代码块语言标识
 */
function inferCodeFenceLang(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  const map = {
    mjs: 'javascript',
    cjs: 'javascript',
    js: 'javascript',
    jsx: 'jsx',
    ts: 'typescript',
    tsx: 'tsx',
    py: 'python',
    json: 'json',
    md: 'markdown',
    yml: 'yaml',
    yaml: 'yaml',
    sh: 'bash',
    ps1: 'powershell',
    css: 'css',
    html: 'html',
    xml: 'xml',
    sql: 'sql',
    go: 'go',
    rs: 'rust',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    h: 'c',
    hpp: 'cpp',
    txt: 'text',
  };
  return map[ext] || '';
}

/**
 * 格式化字节数为易读字符串。
 * @param {number} bytes 字节数
 * @returns {string}
 */
function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * 安全读取一组本地文本文件，并拼装为带路径标注的上下文字符串。
 * @param {string[]} filePaths 待读取的本地文件路径数组
 * @param {object} [limits] 可选的自定义大小与数量限制
 * @returns {Promise<{ contextText: string, files: Array<{ path: string, bytes: number }> }>}
 */
export async function readTextFilesForContext(filePaths, limits = DEFAULT_FILE_LIMITS) {
  if (!Array.isArray(filePaths)) {
    throw new Error('参数 file_paths 必须是字符串数组。');
  }

  const maxFiles = limits.maxFiles ?? DEFAULT_FILE_LIMITS.maxFiles;
  const maxFileBytes = limits.maxFileBytes ?? DEFAULT_FILE_LIMITS.maxFileBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_FILE_LIMITS.maxTotalBytes;

  if (filePaths.length > maxFiles) {
    throw new Error(
      `传入文件数量（${filePaths.length}）超过上限（最多 ${maxFiles} 个文件），请分批提交。`
    );
  }

  let totalBytes = 0;
  const files = [];
  const sections = [];

  for (const rawPath of filePaths) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      throw new Error('file_paths 中包含空路径或非字符串元素。');
    }

    const resolvedPath = path.resolve(rawPath.trim());
    let stat;
    try {
      stat = await fs.stat(resolvedPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`找不到文件：${resolvedPath}`);
      }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        throw new Error(`无权限读取文件：${resolvedPath}`);
      }
      throw new Error(`无法访问文件 ${resolvedPath}：${err?.message || String(err)}`);
    }

    if (!stat.isFile()) {
      throw new Error(`路径不是普通文件（可能为目录）：${resolvedPath}`);
    }

    if (stat.size > maxFileBytes) {
      throw new Error(
        `文件 ${resolvedPath} 大小为 ${formatBytes(stat.size)}，超过单文件上限 ${formatBytes(maxFileBytes)}。`
      );
    }

    totalBytes += stat.size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(
        `累计读取大小已达 ${formatBytes(totalBytes)}，超过总大小上限 ${formatBytes(maxTotalBytes)}，请减少文件数量或拆批处理。`
      );
    }

    const buffer = await fs.readFile(resolvedPath);
    if (looksLikeBinary(buffer)) {
      throw new Error(`文件 ${resolvedPath} 疑似二进制文件，为避免破坏上下文已拒绝读取。`);
    }

    const content = buffer.toString('utf8');
    const lang = inferCodeFenceLang(resolvedPath);
    // 若正文包含三反引号，改用四反引号包裹以避免破坏 Markdown 结构
    const fence = content.includes('```') ? '````' : '```';

    files.push({ path: resolvedPath, bytes: buffer.length });
    sections.push(
      `### 文件：${resolvedPath}（${formatBytes(buffer.length)}）\n${fence}${lang}\n${content}\n${fence}`
    );
  }

  return {
    contextText: sections.join('\n\n'),
    files,
  };
}
