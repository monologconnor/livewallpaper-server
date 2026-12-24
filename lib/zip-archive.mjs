// R58：零 npm 依赖的 ZIP 图包解析/安全解压（仅 store=0 / deflate=8；拒绝加密/多卷/ZIP64/未知压缩/路径穿越；校验 CRC 与大小）。
// 仅用于提取图片扩展名条目；忽略目录、__MACOSX、隐藏文件/目录（. 开头）与 ._*；实际图片 magic 由调用方继续校验。
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const IMAGE_EXT_SET = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'jfif']);
export const ARCHIVE_EXT_SET = new Set(['zip', 'cbz']);
export const UNSUPPORTED_ARCHIVE_EXT_SET = new Set(['rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);

export class ArchiveError extends Error {
  /** @param {'archive_invalid'|'archive_unsupported'|'archive_too_large'} code */
  constructor(code, message) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function extOf(name) {
  const base = String(name || '').split(/[?#]/)[0];
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** 自然数字排序：Mai-oiran (1).png … (10) … (40)；数字段按数值比较，非数字段忽略大小写；完全相等时用原字符串稳定区分。 */
export function compareArchiveNames(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const pa = sa.match(/\d+|\D+/g) || [];
  const pb = sb.match(/\d+|\D+/g) || [];
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i];
    const y = pb[i];
    const xd = /^\d+$/.test(x);
    const yd = /^\d+$/.test(y);
    if (xd && yd) {
      const xv = BigInt(x);
      const yv = BigInt(y);
      if (xv < yv) return -1;
      if (xv > yv) return 1;
      if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    } else {
      const xl = x.toLowerCase();
      const yl = y.toLowerCase();
      if (xl < yl) return -1;
      if (xl > yl) return 1;
    }
  }
  if (pa.length !== pb.length) return pa.length < pb.length ? -1 : 1;
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function normalizeZipName(bytes) {
  const name = bytes.toString('utf8').replace(/\\/g, '/');
  if (!name || name.length > 1024 || name.includes('\u0000')) throw new ArchiveError('archive_invalid', '图包含有非法文件名');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new ArchiveError('archive_invalid', '图包含有绝对路径条目，已拒绝');
  const rawSegments = name.split('/');
  const segments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new ArchiveError('archive_invalid', '图包含有路径穿越条目（..），已拒绝');
    segments.push(seg);
  }
  if (segments.length === 0) return { name: '', normalized: '', isDir: true, segments: [] };
  return { name, normalized: segments.join('/'), segments, isDir: name.endsWith('/') };
}

function isIgnoredArchiveEntry(info) {
  if (info.segments.some((seg) => seg.startsWith('.'))) return true; // 隐藏文件/目录、._*、.DS_Store 等
  if (info.segments.some((seg) => seg === '__MACOSX')) return true;
  const base = info.segments[info.segments.length - 1] || '';
  if (!base || base.startsWith('._')) return true;
  if (base === 'Thumbs.db' || base === 'desktop.ini') return true;
  return false;
}

/**
 * 解析 ZIP 并提取图片条目（仅扩展名在 IMAGE_EXT_SET 内且非忽略项）。不写磁盘。
 * @param {Buffer} buffer
 * @param {{maxEntries?:number,maxUncompressedBytes?:number,onCentralParsed?:(info:{entryCount:number,imageEntryCount:number})=>void}} [options]
 */
export function extractZipImages(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new ArchiveError('archive_invalid', 'ZIP 文件过短或损坏');
  const maxEntries = Math.max(1, Number(options.maxEntries) || 2000);
  const maxUncompressedBytes = Math.max(1024, Number(options.maxUncompressedBytes) || 600 * 1024 * 1024);
  // 1) EOCD（从尾部扫描，允许 ZIP 注释最多 65535 字节）
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 22 - 65535);
  for (let pos = buffer.length - 22; pos >= minPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen <= buffer.length) { eocd = pos; break; }
    }
  }
  if (eocd < 0) throw new ArchiveError('archive_invalid', '不是有效的 ZIP 文件（缺少中央目录结尾记录）');
  const diskNo = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0 || entriesDisk !== totalEntries) throw new ArchiveError('archive_unsupported', '多卷 ZIP 图包暂不支持');
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ArchiveError('archive_unsupported', 'ZIP64 图包暂不支持');
  if (totalEntries > maxEntries) throw new ArchiveError('archive_too_large', `图包条目数 ${totalEntries} 超过上限 ${maxEntries}`);
  if (cdOffset + cdSize > buffer.length || cdOffset < 0 || cdSize < totalEntries * 46) throw new ArchiveError('archive_invalid', 'ZIP 中央目录越界或损坏');
  // 2) 解析中央目录（先完整验证路径/压缩方式/加密/声明大小总和，再解压以防止 zip bomb）
  const records = [];
  let pos = cdOffset;
  let declaredTotal = 0;
  let imageEntryCount = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== CENTRAL_SIG) throw new ArchiveError('archive_invalid', 'ZIP 中央目录条目签名无效');
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const diskStart = buffer.readUInt16LE(pos + 34);
    const externalAttr = buffer.readUInt32LE(pos + 38);
    const localOffset = buffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buffer.length) throw new ArchiveError('archive_invalid', 'ZIP 中央目录条目越界');
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || (flags & 0x2000) !== 0) throw new ArchiveError('archive_unsupported', '加密 ZIP 图包暂不支持');
    if (diskStart !== 0) throw new ArchiveError('archive_unsupported', '多卷 ZIP 图包暂不支持');
    if (method !== 0 && method !== 8) throw new ArchiveError('archive_unsupported', `不支持的 ZIP 压缩方式（method=${method}，仅支持 store/deflate）`);
    if (localOffset === 0xffffffff || compSize === 0xffffffff || uncompSize === 0xffffffff) throw new ArchiveError('archive_unsupported', 'ZIP64 图包暂不支持');
    const nameBytes = buffer.subarray(pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    if (pos > buffer.length) throw new ArchiveError('archive_invalid', 'ZIP 中央目录条目越界');
    if (declaredTotal + uncompSize > maxUncompressedBytes) throw new ArchiveError('archive_too_large', `图包解压后总大小超过上限 ${maxUncompressedBytes} 字节（zip bomb 防护）`);
    declaredTotal += uncompSize;
    const nameInfo = normalizeZipName(nameBytes);
    const isDir = nameInfo.isDir || ((externalAttr >>> 16) & 0o170000) === 0o040000 || ((externalAttr & 0x10) !== 0 && compSize === 0);
    const base = nameInfo.segments[nameInfo.segments.length - 1] || '';
    const ext = extOf(base);
    const isImageCandidate = !isDir && base && !isIgnoredArchiveEntry(nameInfo) && IMAGE_EXT_SET.has(ext);
    if (isImageCandidate) imageEntryCount += 1;
    // 本地文件头 + 压缩数据范围（即使非图片也校验边界，避免损坏/重叠恶意包）
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIG) throw new ArchiveError('archive_invalid', 'ZIP 本地文件头损坏');
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) throw new ArchiveError('archive_invalid', 'ZIP 压缩数据越界');
    records.push({ i, nameInfo, base, ext, isDir, isImageCandidate, flags, method, crc, compSize, uncompSize, dataStart });
  }
  if (pos !== cdOffset + cdSize) throw new ArchiveError('archive_invalid', 'ZIP 中央目录长度不一致');
  if (typeof options.onCentralParsed === 'function') {
    try { options.onCentralParsed({ entryCount: totalEntries, imageEntryCount }); } catch { /* ignore callback errors */ }
  }
  // 3) 提取图片条目并校验 CRC / 解压大小
  const images = [];
  let extractedBytes = 0;
  let ignoredEntries = 0;
  for (const rec of records) {
    if (!rec.isImageCandidate) { ignoredEntries += 1; continue; }
    const compressed = buffer.subarray(rec.dataStart, rec.dataStart + rec.compSize);
    let data;
    if (rec.method === 0) {
      if (rec.compSize !== rec.uncompSize) throw new ArchiveError('archive_invalid', `ZIP 条目存储大小不一致：${rec.nameInfo.normalized}`);
      data = Buffer.from(compressed);
    } else {
      try {
        const hardLimit = Math.max(1, Math.min(rec.uncompSize + 1, maxUncompressedBytes - extractedBytes + 1));
        data = zlib.inflateRawSync(compressed, { maxOutputLength: hardLimit });
      } catch (err) {
        if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger|larger than maxOutputLength/i.test(String(err.message || '')))) {
          throw new ArchiveError('archive_too_large', `图包条目解压后超过声明/上限：${rec.nameInfo.normalized}`);
        }
        throw new ArchiveError('archive_invalid', `ZIP 条目解压失败：${rec.nameInfo.normalized}`);
      }
      if (data.length !== rec.uncompSize) throw new ArchiveError('archive_invalid', `ZIP 条目解压大小与声明不符：${rec.nameInfo.normalized}`);
    }
    if (extractedBytes + data.length > maxUncompressedBytes) throw new ArchiveError('archive_too_large', `图包解压后总大小超过上限 ${maxUncompressedBytes} 字节`);
    extractedBytes += data.length;
    const actualCrc = crc32(data);
    if (actualCrc !== rec.crc) throw new ArchiveError('archive_invalid', `ZIP 条目 CRC 校验失败：${rec.nameInfo.normalized}`);
    images.push({
      name: rec.base,
      path: rec.nameInfo.normalized,
      entryPath: rec.nameInfo.name,
      ext: rec.ext === 'jpeg' ? 'jpg' : rec.ext,
      buffer: data,
      crc: actualCrc,
      index: rec.i,
      declaredUncompressed: rec.uncompSize,
    });
  }
  return { images, entryCount: totalEntries, imageEntryCount, ignoredEntries, totalUncompressed: declaredTotal };
}
