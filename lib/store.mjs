// 配置与播放列表的读写。
//
// 文件位置（默认 `nas-server/data/`，可用 DATA_DIR 覆盖）：
//   data/config.json     服务器配置：server / roots / scan
//   data/playlists.json  播放列表数组（服务端独占，与客户端 .metadata/.playlist 无关）
//
// 写入一律“临时文件 + rename”，进程被 kill 也不会留下半截 JSON；
// 读到损坏文件时不崩溃：把原文件备份成 `.bak` 再用默认值重建。

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { badRequest } from './errors.mjs';

/** root id 只允许字母数字下划线短横，避免出现在 URL 路径里需要转义 */
const ROOT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** 播放时长：mm:ss 或 hh:mm:ss */
const DURATION_RE = /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/;

/** 首次运行时的默认配置（容器里的路径约定） */
export function defaultConfig() {
  return {
    server: { name: 'LiveWallpaper NAS', port: 8686 },
    roots: [{ id: 'default', label: '壁纸库', path: '/wallpapers' }],
    scan: { maxFiles: 20000, ignoreDirs: ['.metadata', '.cache', 'node_modules'] },
  };
}

/** 默认播放列表设置 */
export function defaultSettings() {
  return { duration: '01:00', shuffle: false };
}

// ---------------------------------------------------------------- R33b：profile 化配置

/** 默认 profile 配置（新装 default / 迁移无旧 roots 时；与旧 config.json 的 roots/scan 一致） */
export function defaultProfileConfig() {
  const base = defaultConfig();
  return { schema: 1, roots: base.roots, scan: base.scan };
}

/** 新建 profile 的初始配置：roots 为空（不继承 default 的库），scan 用默认值 */
export function emptyProfileConfig() {
  return { schema: 1, roots: [], scan: defaultConfig().scan };
}

/**
 * 宽松规范化 profile 配置（读盘/迁移用）：
 * - 兼容旧 `{server,roots,scan}` 与新 `{schema,roots,scan}`；
 * - roots 缺失/非法按 base 兜底（default profile 用默认根；新建 profile 用空数组）；
 * - scan 缺失/非法按默认值；
 * - 返回 `{schema:1, roots, scan}`。
 * @param {any} raw
 * @param {{emptyRoots?:boolean}} [options] emptyRoots=true 时缺失 roots 用 [] 而非默认 /wallpapers
 */
export function normalizeStoredProfileConfig(raw, { emptyRoots = false } = {}) {
  const base = emptyRoots ? emptyProfileConfig() : defaultProfileConfig();
  if (!isPlainObject(raw)) return base;
  const rawRoots = raw.roots === undefined ? base.roots : raw.roots;
  // roots 缺失或不是数组时回落到 base：非 default profile（emptyRoots）回落 []，
  // 不能走 normalizeRoots 的默认 /wallpapers——否则一个损坏的 roots 字段会把别的库暴露给该 profile。
  const roots = Array.isArray(rawRoots) ? normalizeRoots(rawRoots, { strict: false }) : base.roots;
  const scan = normalizeScan(raw.scan, { strict: false });
  return { schema: 1, roots, scan };
}

/** 全局 server 配置（`data/config.json` 迁移后只保留 server 段） */
export function normalizeServerConfig(raw) {
  if (!isPlainObject(raw)) return { server: defaultConfig().server };
  return { server: normalizeServer(raw.server, { strict: false }) };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * 校验并规范化 roots 数组（写入配置时用严格模式，读文件时用宽松模式）。
 * @param {any} raw
 * @param {{strict:boolean}} options
 */
export function normalizeRoots(raw, { strict }) {
  if (!Array.isArray(raw)) {
    if (strict) throw badRequest('invalid_config', 'roots 必须是数组');
    return defaultConfig().roots;
  }
  const seen = new Set();
  const roots = [];
  raw.forEach((item, index) => {
    if (!isPlainObject(item)) {
      if (strict) throw badRequest('invalid_config', `roots[${index}] 必须是对象`);
      return;
    }
    const id = asString(item.id).trim() || (index === 0 ? 'default' : '');
    if (!ROOT_ID_RE.test(id)) {
      if (strict) throw badRequest('invalid_config', `roots[${index}].id 只能包含字母/数字/下划线/短横（1-32 位）`);
      return;
    }
    if (seen.has(id)) {
      if (strict) throw badRequest('invalid_config', `roots 中 id 重复：${id}`);
      return;
    }
    const rootPath = asString(item.path).trim();
    if (!rootPath || rootPath.includes('\0')) {
      if (strict) throw badRequest('invalid_config', `roots[${index}].path 不能为空`);
      return;
    }
    if (!path.isAbsolute(rootPath)) {
      if (strict) throw badRequest('invalid_config', `roots[${index}].path 必须是绝对路径（收到 ${rootPath}）`);
      return;
    }
    seen.add(id);
    roots.push({ id, label: asString(item.label).trim() || id, path: rootPath });
  });
  return roots;
}

/** 校验 server 段；宽松模式下无法识别的字段沿用默认值 */
function normalizeServer(raw, { strict }) {
  const base = defaultConfig().server;
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    if (strict) throw badRequest('invalid_config', 'server 必须是对象');
    return base;
  }
  const name = raw.name === undefined ? base.name : asString(raw.name).trim();
  if (!name || name.length > 64) {
    if (strict) throw badRequest('invalid_config', 'server.name 不能为空且不超过 64 字符');
    return base;
  }
  let port = base.port;
  if (raw.port !== undefined) {
    port = Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      if (strict) throw badRequest('invalid_config', 'server.port 必须是 1-65535 的整数');
      port = base.port;
    }
  }
  return { ...base, name, port };
}

/** 校验 scan 段 */
export function normalizeScan(raw, { strict }) {
  const base = defaultConfig().scan;
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    if (strict) throw badRequest('invalid_config', 'scan 必须是对象');
    return base;
  }
  let maxFiles = base.maxFiles;
  if (raw.maxFiles !== undefined) {
    maxFiles = Number(raw.maxFiles);
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 1000000) {
      if (strict) throw badRequest('invalid_config', 'scan.maxFiles 必须是 1-1000000 的整数');
      maxFiles = base.maxFiles;
    }
  }
  let ignoreDirs = base.ignoreDirs;
  if (raw.ignoreDirs !== undefined) {
    if (!Array.isArray(raw.ignoreDirs)) {
      if (strict) throw badRequest('invalid_config', 'scan.ignoreDirs 必须是字符串数组');
    } else {
      const names = raw.ignoreDirs
        .map((name) => asString(name).trim())
        .filter((name) => name && !name.includes('/') && !name.includes('\\'));
      if (strict && names.length !== raw.ignoreDirs.length) {
        throw badRequest('invalid_config', 'scan.ignoreDirs 只能是不含路径分隔符的目录名');
      }
      ignoreDirs = [...new Set(names)];
    }
  }
  return { maxFiles, ignoreDirs };
}

/** 严格校验（API 写入）：任何不认识/不合法的字段都 400 */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) throw badRequest('invalid_config', '配置必须是 JSON 对象');
  const base = defaultConfig();
  return {
    server: normalizeServer(raw.server, { strict: true }),
    roots: normalizeRoots(raw.roots === undefined ? base.roots : raw.roots, { strict: true }),
    scan: normalizeScan(raw.scan, { strict: true }),
  };
}

/** 宽松规范化（读盘）：坏字段丢掉，用默认值补齐，尽量不因为手改坏了文件就起不来 */
export function normalizeStoredConfig(raw) {
  if (!isPlainObject(raw)) return defaultConfig();
  const base = defaultConfig();
  return {
    server: normalizeServer(raw.server, { strict: false }),
    roots: normalizeRoots(raw.roots === undefined ? base.roots : raw.roots, { strict: false }),
    scan: normalizeScan(raw.scan, { strict: false }),
  };
}

/**
 * 把 PUT /api/config 的补丁合并进现有配置：顶层按 key 覆盖，server/scan 段内逐字段覆盖。
 * 客户端只想改 roots 时只传 roots 即可。
 */
export function mergeConfig(current, patch) {
  if (!isPlainObject(patch)) throw badRequest('invalid_config', '配置必须是 JSON 对象');
  const merged = {
    server: isPlainObject(patch.server) ? { ...current.server, ...patch.server } : current.server,
    roots: patch.roots === undefined ? current.roots : patch.roots,
    scan: isPlainObject(patch.scan) ? { ...current.scan, ...patch.scan } : current.scan,
  };
  return validateConfig(merged);
}

/**
 * 播放列表设置：duration / shuffle。
 * - 默认返回补齐默认值的完整对象（新建、读盘用）；
 * - `partial: true` 时只返回调用方真正给出的字段（PATCH 用），交给上层做合并，
 *   否则「只改时长」会把 shuffle 冲回默认值。
 */
export function normalizeSettings(raw, { strict = true, partial = false } = {}) {
  const base = defaultSettings();
  if (raw === undefined) return partial ? {} : base;
  if (!isPlainObject(raw)) {
    if (strict) throw badRequest('invalid_settings', 'settings 必须是对象');
    return partial ? {} : base;
  }
  const out = {};
  if (raw.duration !== undefined) {
    const duration = asString(raw.duration).trim();
    if (!DURATION_RE.test(duration)) {
      if (strict) throw badRequest('invalid_settings', 'settings.duration 格式应为 mm:ss 或 hh:mm:ss');
      out.duration = base.duration;
    } else {
      out.duration = duration;
    }
  }
  if (raw.shuffle !== undefined) {
    if (typeof raw.shuffle !== 'boolean') {
      if (strict) throw badRequest('invalid_settings', 'settings.shuffle 必须是布尔值');
      out.shuffle = base.shuffle;
    } else {
      out.shuffle = raw.shuffle;
    }
  }
  return partial ? out : { ...base, ...out };
}

/** 校验播放列表名 */
export function normalizeName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw badRequest('invalid_name', '播放列表名不能为空');
  if (name.length > 100) throw badRequest('invalid_name', '播放列表名不能超过 100 字符');
  return name;
}

/** 校验 items 数组：字符串 id，去重（保留首次出现顺序） */
export function normalizeItems(raw) {
  if (!Array.isArray(raw)) throw badRequest('invalid_items', 'items 必须是字符串数组');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw badRequest('invalid_items', 'items 里每项都必须是壁纸 id 字符串');
    const id = item.trim();
    if (!id || id.length > 64) throw badRequest('invalid_items', `非法壁纸 id：${JSON.stringify(item)}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 生成播放列表 id：pl_ + 8 位十六进制 */
export function newPlaylistId() {
  return `pl_${crypto.randomBytes(4).toString('hex')}`;
}

/** 宽松规范化一条播放列表（读盘/迁移用） */
export function normalizeStoredPlaylist(raw) {
  if (!isPlainObject(raw)) return null;
  const id = asString(raw.id).trim();
  const name = asString(raw.name).trim();
  if (!id || !name) return null;
  const items = Array.isArray(raw.items) ? raw.items.filter((item) => typeof item === 'string' && item.trim()) : [];
  const now = new Date().toISOString();
  return {
    id,
    name: name.slice(0, 100),
    items: [...new Set(items.map((item) => item.trim()))],
    settings: normalizeSettings(raw.settings, { strict: false }),
    createdAt: asString(raw.createdAt) || now,
    updatedAt: asString(raw.updatedAt) || now,
  };
}

/** 原子写 JSON：先写同目录临时文件，再 rename 覆盖，避免半截文件 */
export async function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const body = `${JSON.stringify(data, null, 2)}\n`;
  await fsp.writeFile(tmp, body, 'utf8');
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    // rename 失败（跨设备/被占用）时清理临时文件再抛出，不留下垃圾
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 读 JSON；不存在返回 null；解析失败则备份成 .bak 并返回 null（由调用方用默认值重建）。
 * @param {string} file
 * @param {(msg:string)=>void} warn
 */
async function readJson(file, warn) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    const bak = `${file}.bak`;
    try {
      await fsp.rename(file, bak);
      warn(`[store] ${path.basename(file)} 解析失败（${err.message}），已备份为 ${path.basename(bak)} 并重建默认内容`);
    } catch (renameErr) {
      warn(`[store] ${path.basename(file)} 解析失败且无法备份（${renameErr.message}），将用默认内容覆盖`);
    }
    return null;
  }
}

/**
 * 配置与播放列表的存储门面。
 * R33b：`profile: true` 时作为每 profile 的数据存储（config.json 仅含 roots/scan + schema，
 * playlists.json 为该 profile 的播放列表）；默认（false）保持旧单目录模式（兼容旧调用）。
 */
export class Store {
  /**
   * @param {{dataDir:string, warn?:(msg:string)=>void, profile?:boolean, emptyRoots?:boolean}} options
   *   profile=true：profile 模式（roots/scan 写入 profile 的 config.json）；
   *   emptyRoots=true：profile 模式缺省/损坏配置时 roots 用 []（非 default profile）。
   */
  constructor({ dataDir, warn = console.warn, profile = false, emptyRoots = false }) {
    this.dataDir = dataDir;
    this.profileMode = profile === true;
    this.emptyRoots = emptyRoots === true;
    this.configPath = path.join(dataDir, 'config.json');
    this.playlistsPath = path.join(dataDir, 'playlists.json');
    this.warn = warn;
    this.config = this.profileMode ? (this.emptyRoots ? emptyProfileConfig() : defaultProfileConfig()) : defaultConfig();
    this.playlists = [];
  }

  /** 确保数据目录存在，加载（或首次生成）配置文件与播放列表 */
  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });

    if (this.profileMode) {
      // profile 配置：{schema:1, roots, scan}；损坏 → readJson 备份 .bak 后按默认重建
      const base = this.emptyRoots ? emptyProfileConfig() : defaultProfileConfig();
      const rawConfig = await readJson(this.configPath, this.warn);
      this.config = rawConfig === null
        ? base
        : normalizeStoredProfileConfig(rawConfig, { emptyRoots: this.emptyRoots });
      if (rawConfig === null) await writeJsonAtomic(this.configPath, this.config);
    } else {
      const rawConfig = await readJson(this.configPath, this.warn);
      this.config = normalizeStoredConfig(rawConfig);
      if (rawConfig === null) await writeJsonAtomic(this.configPath, this.config);
    }

    const rawPlaylists = await readJson(this.playlistsPath, this.warn);
    this.playlists = Array.isArray(rawPlaylists)
      ? rawPlaylists.map(normalizeStoredPlaylist).filter(Boolean)
      : [];
    if (!Array.isArray(rawPlaylists)) await writeJsonAtomic(this.playlistsPath, this.playlists);
  }

  /**
   * 合并并保存配置，返回保存后的完整配置。
   * profile 模式：只接受 roots/scan（server 段由 ProfileRegistry 的全局 config 管理）；
   * 旧模式：保持 `{server, roots, scan}` 合并。
   */
  async updateConfig(patch) {
    if (this.profileMode) {
      const current = { server: defaultConfig().server, roots: this.config.roots, scan: this.config.scan };
      const merged = mergeConfig(current, { roots: patch?.roots, scan: patch?.scan });
      const next = { schema: 1, roots: merged.roots, scan: merged.scan };
      await writeJsonAtomic(this.configPath, next);
      this.config = next;
      return next;
    }
    const next = mergeConfig(this.config, patch);
    await writeJsonAtomic(this.configPath, next);
    this.config = next;
    return next;
  }

  /** 落盘播放列表（调用方应先改 this.playlists） */
  async savePlaylists() {
    await writeJsonAtomic(this.playlistsPath, this.playlists);
  }

  /** 按 id 找播放列表 */
  getPlaylist(id) {
    return this.playlists.find((item) => item.id === id) || null;
  }

  /** 新建播放列表并落盘 */
  async createPlaylist({ name, items }) {
    const now = new Date().toISOString();
    const playlist = {
      id: newPlaylistId(),
      name,
      items,
      settings: defaultSettings(),
      createdAt: now,
      updatedAt: now,
    };
    this.playlists.push(playlist);
    await this.savePlaylists();
    return playlist;
  }

  /** 修改名称/设置并落盘 */
  async updatePlaylist(id, { name, settings }) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    if (name !== undefined) playlist.name = name;
    if (settings !== undefined) playlist.settings = { ...playlist.settings, ...settings };
    playlist.updatedAt = new Date().toISOString();
    await this.savePlaylists();
    return playlist;
  }

  /** 覆盖成员与顺序并落盘 */
  async setPlaylistItems(id, items) {
    const playlist = this.getPlaylist(id);
    if (!playlist) return null;
    playlist.items = items;
    playlist.updatedAt = new Date().toISOString();
    await this.savePlaylists();
    return playlist;
  }

  /** 删除播放列表并落盘；返回是否真的删掉了 */
  async deletePlaylist(id) {
    const index = this.playlists.findIndex((item) => item.id === id);
    if (index === -1) return false;
    this.playlists.splice(index, 1);
    await this.savePlaylists();
    return true;
  }
}
