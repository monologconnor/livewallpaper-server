// R33b：服务端 Profile 注册表、目录解析、默认迁移与 profile 选择解析。
//
// 数据布局（DATA_DIR）：
//   profiles.json                 注册表 {schema:1, defaultProfile:"default", profiles:[{id,name,createdAt,updatedAt}]}
//                                 —— 无 active/当前 profile 字段；选择由每个请求的 X-Profile / ?profile= 指定
//   config.json                   迁移后仅全局 {server:{name,port}}
//   config.legacy.json            迁移前 config.json 的原样备份（仅迁移时生成；已存在则保留首个）
//   playlists.json / covers/      旧数据保留（回退用），新代码不读写
//   .migration-profile-v1.json    迁移标记（幂等；记录版本/时间/来源）
//   profiles/<id>/                per-profile 数据（config/playlists/sources/subscriptions/candidates/preferences/covers）
//
// 安全：id 白名单 `PROFILE_ID_RE`，name 绝不拼路径；路径经 resolveProfileDataDir 校验在数据根内。
// 本模块零依赖（只用 node:* 与现有 store/feed-store/errors）。

import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { HttpError, badRequest, notFound } from './errors.mjs';
import {
  writeJsonAtomic,
  defaultConfig,
  defaultProfileConfig,
  emptyProfileConfig,
  normalizeStoredProfileConfig,
  normalizeServerConfig,
  normalizeRoots,
  normalizeScan,
  normalizeStoredPlaylist,
} from './store.mjs';
import { FeedStore, resolveProfileDataDir } from './feed-store.mjs';

export const DEFAULT_PROFILE_ID = 'default';
export const DEFAULT_PROFILE_NAME = '默认';
/** profile id 白名单：default 保留；其余由服务端生成 pr_ + 8 位小写十六进制 */
export const PROFILE_ID_RE = /^(default|pr_[0-9a-f]{8})$/;
/** profile 数量上限（含 default） */
export const MAX_PROFILES = 64;
/** profile 名称长度上限 */
export const PROFILE_NAME_MAX = 64;
/** 禁止控制字符（名称仅展示用，绝不拼路径） */
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验 profile id 格式（不查存在性）。非法 → 400 invalid_profile（错误信息不泄露内部路径）。
 * @param {any} id
 * @returns {string}
 */
export function validateProfileId(id) {
  if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) {
    throw badRequest('invalid_profile', `非法 profile id：${String(id ?? '').slice(0, 64)}`);
  }
  return id;
}

/**
 * 校验 profile 名称（Trim 后 1-64 字符、禁止控制字符；仅展示用）。
 * @param {any} raw
 * @returns {string}
 */
export function validateProfileName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > PROFILE_NAME_MAX) {
    throw badRequest('invalid_name', `profile 名称需为 1-${PROFILE_NAME_MAX} 个字符`);
  }
  if (CONTROL_RE.test(name)) throw badRequest('invalid_name', 'profile 名称不能包含控制字符');
  return name;
}

/**
 * 解析请求的 profile 选择（每请求）：
 *   - Header `X-Profile`（首选）与 query `profile` 都取；
 *   - 都空 → default（旧客户端兼容）；
 *   - 都非空且不同 → 400 profile_conflict；
 *   - 解码后按 PROFILE_ID_RE 校验 → 400 invalid_profile；
 *   - 不查存在性（调用方按 registry 查 → 404 profile_not_found），不隐式创建、不静默回退。
 * @param {{header?:any, query?:any}} source
 * @returns {string} profile id
 */
export function resolveProfileRequest({ header, query } = {}) {
  const h = typeof header === 'string' ? header.trim() : '';
  const q = typeof query === 'string' ? query.trim() : '';
  if (h && q && h !== q) {
    throw new HttpError(
      400,
      'profile_conflict',
      `X-Profile（${h.slice(0, 64)}）与 query profile（${q.slice(0, 64)}）不一致，请只指定一个`,
    );
  }
  const selected = h || q || DEFAULT_PROFILE_ID;
  if (!PROFILE_ID_RE.test(selected)) {
    throw badRequest('invalid_profile', `非法 profile id：${selected.slice(0, 64)}`);
  }
  return selected;
}

/** API 展示用 profile 对象（isDefault 由 id 推导） */
export function toProfileView(entry) {
  return {
    id: entry.id,
    name: entry.name,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    isDefault: entry.id === DEFAULT_PROFILE_ID,
  };
}

function makeEntry(id, name, createdAt, updatedAt) {
  const now = new Date().toISOString();
  return {
    id,
    name: name || (id === DEFAULT_PROFILE_ID ? DEFAULT_PROFILE_NAME : id),
    createdAt: createdAt || now,
    updatedAt: updatedAt || createdAt || now,
  };
}

/** 非破坏性读 JSON：缺失/损坏不改名、不删除原文件（迁移需要保留旧数据） */
async function readJsonSafe(file, warn, label) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, raw: null, corrupt: false };
    throw err;
  }
  try {
    return { exists: true, raw: JSON.parse(text), corrupt: false };
  } catch (err) {
    warn(`[profiles] ${label} 解析失败（${err.message}），按默认值处理（原文件保留）`);
    return { exists: true, raw: null, corrupt: true };
  }
}

/** 宽松规范化注册表条目：非法 id 丢弃、重复 id 丢弃、名称去重；缺 default 自动补；保证 default 排首位 */
function normalizeRegistryEntries(raw) {
  const now = new Date().toISOString();
  let changed = false;
  if (!isPlainObject(raw) || !Array.isArray(raw.profiles)) {
    return { profiles: [makeEntry(DEFAULT_PROFILE_ID, DEFAULT_PROFILE_NAME, now, now)], changed: true, invalidShape: true };
  }
  const seenIds = new Set();
  const seenNames = new Set();
  const items = raw.profiles;
  const defaultRaw = items.find((item) => isPlainObject(item) && typeof item.id === 'string' && item.id.trim() === DEFAULT_PROFILE_ID);
  const ordered = defaultRaw ? [defaultRaw, ...items.filter((item) => item !== defaultRaw)] : items;
  const out = [];
  for (const item of ordered) {
    if (!isPlainObject(item)) {
      changed = true;
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!PROFILE_ID_RE.test(id) || seenIds.has(id)) {
      changed = true;
      continue;
    }
    seenIds.add(id);
    let name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > PROFILE_NAME_MAX || CONTROL_RE.test(name)) {
      changed = true;
      name = id === DEFAULT_PROFILE_ID ? DEFAULT_PROFILE_NAME : id;
    }
    name = name.slice(0, PROFILE_NAME_MAX);
    if (seenNames.has(name.toLowerCase())) {
      changed = true;
      // 追加 id 尾缀保证不重名（id 已去重 → 有限步内终止）
      const suffix = `·${id}`;
      let candidate = `${name.slice(0, Math.max(0, PROFILE_NAME_MAX - suffix.length))}${suffix}`.trim();
      let n = 1;
      while (seenNames.has(candidate.toLowerCase())) {
        const suffix2 = `·${id}#${n}`;
        candidate = `${name.slice(0, Math.max(0, PROFILE_NAME_MAX - suffix2.length))}${suffix2}`.trim();
        n += 1;
      }
      name = candidate;
    }
    seenNames.add(name.toLowerCase());
    const createdAt = typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : now;
    const updatedAt = typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : createdAt;
    if (createdAt !== item.createdAt || updatedAt !== item.updatedAt) changed = true;
    out.push({ id, name, createdAt, updatedAt });
  }
  if (!seenIds.has(DEFAULT_PROFILE_ID)) {
    changed = true;
    out.unshift(makeEntry(DEFAULT_PROFILE_ID, DEFAULT_PROFILE_NAME, now, now));
  }
  const defaultProfileRaw = raw.defaultProfile;
  if (defaultProfileRaw !== undefined && defaultProfileRaw !== DEFAULT_PROFILE_ID) changed = true;
  return { profiles: out, changed, invalidShape: false };
}

/**
 * ProfileRegistry：profiles.json 注册表 + 每 profile 目录 + 默认迁移。
 * CRUD 调用方（Api）用 serialize() 串行化，避免 registry/目录并发写坏。
 */
export class ProfileRegistry {
  /**
   * @param {{dataDir:string, warn?:(msg:string)=>void}} options
   */
  constructor({ dataDir, warn = console.warn } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('ProfileRegistry 需要 dataDir');
    this.dataDir = path.resolve(dataDir.trim());
    this.profilesRoot = path.join(this.dataDir, 'profiles');
    this.registryPath = path.join(this.dataDir, 'profiles.json');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.legacyConfigPath = path.join(this.dataDir, 'config.legacy.json');
    this.legacyPlaylistsPath = path.join(this.dataDir, 'playlists.json');
    this.legacyCoversDir = path.join(this.dataDir, 'covers');
    this.markerPath = path.join(this.dataDir, '.migration-profile-v1.json');
    this.warn = typeof warn === 'function' ? warn : console.warn;
    /** @type {{id:string,name:string,createdAt:string,updatedAt:string}[]} */
    this.profiles = [];
    this.serverConfig = { server: defaultConfig().server };
    this._queue = Promise.resolve();
    this._ready = null;
  }

  /** 初始化（幂等）：迁移/加载注册表 + 确保全局配置与 default 目录 */
  init() {
    if (!this._ready) this._ready = this._init();
    return this._ready;
  }

  /** 串行化 registry/CRUD 写操作 */
  serialize(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  async _init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.profilesRoot, { recursive: true });
    if (await pathExists(this.registryPath)) {
      await this._loadRegistry();
      await fsp.mkdir(this.profileDirPath(DEFAULT_PROFILE_ID), { recursive: true });
      if (!(await pathExists(this.markerPath))) {
        // 已有注册表但没有标记（例如更早版本/手工准备的数据）：补标记，不重跑迁移
        await writeJsonAtomic(this.markerPath, {
          version: 1,
          at: new Date().toISOString(),
          source: 'existing',
          hadLegacyData: false,
        });
      }
    } else {
      await this._migrateOrInit();
    }
    return this;
  }

  // ---------------------------------------------------------------- 注册表加载/保存

  async _writeRegistry() {
    const data = {
      schema: 1,
      defaultProfile: DEFAULT_PROFILE_ID,
      profiles: this.profiles.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })),
    };
    await writeJsonAtomic(this.registryPath, data);
  }

  async _backupRegistry() {
    const bak = `${this.registryPath}.bak`;
    try {
      await fsp.rename(this.registryPath, bak);
      this.warn(`[profiles] profiles.json 解析失败或结构不合法，已备份为 ${path.basename(bak)} 并重建 default（不删除旧 profile 目录）`);
    } catch (err) {
      this.warn(`[profiles] profiles.json 损坏且无法备份（${err.message}），将重建注册表（不删除旧 profile 目录）`);
    }
  }

  async _loadRegistry() {
    const res = await readJsonSafe(this.registryPath, this.warn, 'profiles.json');
    let backup = false;
    if (res.corrupt) backup = true;
    const normalized = normalizeRegistryEntries(res.corrupt ? null : res.raw);
    if (normalized.invalidShape) backup = true;
    if (backup) await this._backupRegistry();
    this.profiles = normalized.profiles;
    if (backup || normalized.changed || normalized.invalidShape) await this._writeRegistry();
    await this._loadGlobalServerConfig();
  }

  /** 全局 server 配置：读宽松规范化；缺失/损坏重建；旧完整 config 会重写为仅 server 段 */
  async _loadGlobalServerConfig() {
    const res = await readJsonSafe(this.configPath, this.warn, 'config.json');
    let cfg;
    let needWrite = false;
    if (!res.exists) {
      cfg = { server: defaultConfig().server };
      needWrite = true;
    } else if (res.corrupt) {
      await this._backupFile(this.configPath, '.bak', 'config.json');
      cfg = { server: defaultConfig().server };
      needWrite = true;
    } else {
      cfg = normalizeServerConfig(res.raw);
      // 迁移后 config.json 只保留 server 段；旧完整 config（含 roots/scan）在此归一化时重写
      if (!isPlainObject(res.raw) || JSON.stringify(cfg) !== JSON.stringify(res.raw)) needWrite = true;
    }
    this.serverConfig = cfg;
    if (needWrite) await writeJsonAtomic(this.configPath, cfg);
  }

  async _backupFile(file, suffix, label) {
    try {
      await fsp.rename(file, `${file}${suffix}`);
      this.warn(`[profiles] ${label} 损坏，已备份为 ${path.basename(file)}${suffix} 并重建默认内容`);
    } catch (err) {
      this.warn(`[profiles] ${label} 损坏且无法备份（${err.message}），将重建默认内容`);
    }
  }

  // ---------------------------------------------------------------- 迁移 / 新装

  async _migrateOrInit() {
    const legacyCfg = await readJsonSafe(this.configPath, this.warn, 'config.json');
    const legacyPl = await readJsonSafe(this.legacyPlaylistsPath, this.warn, 'playlists.json');
    let legacyCovers = false;
    try {
      legacyCovers = (await fsp.stat(this.legacyCoversDir)).isDirectory();
    } catch {
      legacyCovers = false;
    }
    const hadLegacy = legacyCfg.exists || legacyPl.exists || legacyCovers;

    // 1) 备份旧 config.json 原样（已存在 config.legacy.json 则保留首个，不覆盖丢失）
    if (legacyCfg.exists) {
      try {
        await fsp.copyFile(this.configPath, this.legacyConfigPath, fsConstants.COPYFILE_EXCL);
      } catch (err) {
        if (err.code !== 'EEXIST') this.warn(`[profiles] 备份 config.legacy.json 失败：${err.message}（旧 config.json 保留）`);
      }
    }

    // 2) default profile 数据：旧 roots/scan、旧 playlists 的规范化拷贝、占位文件、尽力复制旧 covers
    const defaultConfigValue = legacyCfg.exists && isPlainObject(legacyCfg.raw)
      ? normalizeStoredProfileConfig(legacyCfg.raw)
      : defaultProfileConfig();
    const playlists = legacyPl.exists && Array.isArray(legacyPl.raw)
      ? legacyPl.raw.map(normalizeStoredPlaylist).filter(Boolean)
      : [];
    await this._initializeProfileDir(DEFAULT_PROFILE_ID, {
      config: defaultConfigValue,
      playlists,
      seedCoversFrom: legacyCovers ? this.legacyCoversDir : null,
    });

    // 3) 全局 config.json 重写为仅 server 段（保留旧 server；缺失/非法用默认）
    const legacyRaw = legacyCfg.exists && isPlainObject(legacyCfg.raw) ? legacyCfg.raw : null;
    this.serverConfig = normalizeServerConfig(legacyRaw);
    await writeJsonAtomic(this.configPath, this.serverConfig);

    // 4) 注册表最后写（失败则下次启动仍走迁移/新装重试；不删旧数据）
    const now = new Date().toISOString();
    this.profiles = [makeEntry(DEFAULT_PROFILE_ID, DEFAULT_PROFILE_NAME, now, now)];
    await this._writeRegistry();

    // 5) 迁移标记（幂等；记录来源）
    await writeJsonAtomic(this.markerPath, {
      version: 1,
      at: new Date().toISOString(),
      source: hadLegacy ? 'legacy' : 'fresh',
      hadLegacyData: hadLegacy,
    });
  }

  /**
   * 初始化一个 profile 目录（不覆盖已存在的文件 → 迁移重试幂等）：
   * config.json / playlists.json / 四个占位文件 / covers/（可尽力从旧 covers 复制）。
   */
  async _initializeProfileDir(id, { config, playlists = [], seedCoversFrom = null } = {}) {
    const dir = this.profileDirPath(id);
    await fsp.mkdir(dir, { recursive: true });

    const configPath = path.join(dir, 'config.json');
    if (!(await pathExists(configPath))) {
      await writeJsonAtomic(configPath, config || (id === DEFAULT_PROFILE_ID ? defaultProfileConfig() : emptyProfileConfig()));
    }
    const playlistsPath = path.join(dir, 'playlists.json');
    if (!(await pathExists(playlistsPath))) {
      await writeJsonAtomic(playlistsPath, Array.isArray(playlists) ? playlists : []);
    }

    // 4 个占位文件空 schema（FeedStore 负责创建/修复）
    const feed = new FeedStore({ dataDir: dir, warn: this.warn });
    await feed.init();

    const coversDir = path.join(dir, 'covers');
    await fsp.mkdir(coversDir, { recursive: true });
    if (seedCoversFrom) await this._copyCoversBestEffort(seedCoversFrom, coversDir);
  }

  /** 尽力复制旧 data/covers/* 到 profile covers（失败仅告警，不阻塞迁移；旧封面保留） */
  async _copyCoversBestEffort(srcDir, dstDir) {
    let entries;
    try {
      entries = await fsp.readdir(srcDir, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') this.warn(`[profiles] 读取旧 covers 失败：${err.message}`);
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const target = path.join(dstDir, entry.name);
      if (await pathExists(target)) continue;
      try {
        await fsp.copyFile(path.join(srcDir, entry.name), target);
      } catch (err) {
        this.warn(`[profiles] 复制旧封面失败 ${entry.name}：${err.message}`);
      }
    }
  }

  // ---------------------------------------------------------------- 查询 / 路径

  listProfiles() {
    return this.profiles.map((profile) => ({ ...profile }));
  }

  getProfile(id) {
    return this.profiles.find((profile) => profile.id === id) || null;
  }

  /**
   * profile 数据目录（绝对路径）：id 白名单 + resolveProfileDataDir 校验在数据根内。
   * @param {string} id
   */
  profileDirPath(id) {
    validateProfileId(id);
    const dir = resolveProfileDataDir(this.dataDir, path.join('profiles', id));
    if (path.dirname(dir) !== this.profilesRoot || path.basename(dir) !== id) {
      throw new HttpError(400, 'invalid_profile', `非法 profile id：${String(id).slice(0, 64)}`);
    }
    return dir;
  }

  // ---------------------------------------------------------------- CRUD（调用方用 serialize 串行）

  _nameTaken(name, excludeId = null) {
    const lower = name.toLowerCase();
    return this.profiles.some((profile) => profile.id !== excludeId && profile.name.toLowerCase() === lower);
  }

  /**
   * 创建 profile（默认 roots=[]；可选 roots/scan 严格校验）。目录与文件先建，注册表最后写。
   * @param {{name:any, roots?:any, scan?:any}} input
   */
  async createProfile({ name, roots = [], scan } = {}) {
    const cleanName = validateProfileName(name);
    if (this._nameTaken(cleanName)) {
      throw new HttpError(409, 'profile_name_conflict', `profile 名称已存在：${cleanName}`);
    }
    if (this.profiles.length >= MAX_PROFILES) {
      throw new HttpError(409, 'profile_limit', `profile 数量已达上限 ${MAX_PROFILES}`);
    }
    const cleanRoots = normalizeRoots(roots, { strict: true });
    const cleanScan = normalizeScan(scan, { strict: true });

    let id = '';
    do {
      id = `pr_${crypto.randomBytes(4).toString('hex')}`;
    } while (this.getProfile(id) || (await pathExists(this.profileDirPath(id))));

    const now = new Date().toISOString();
    const entry = { id, name: cleanName, createdAt: now, updatedAt: now };
    await this._initializeProfileDir(id, {
      config: { schema: 1, roots: cleanRoots, scan: cleanScan },
      playlists: [],
    });
    this.profiles.push(entry);
    try {
      await this._writeRegistry();
    } catch (err) {
      this.profiles = this.profiles.filter((profile) => profile.id !== id);
      await fsp.rm(this.profileDirPath(id), { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    return { ...entry };
  }

  /** 改名（id 不变；名称不区分大小写唯一） */
  async renameProfile(id, name) {
    validateProfileId(id);
    const profile = this.getProfile(id);
    if (!profile) throw notFound('profile_not_found', `没有 id 为 ${String(id).slice(0, 64)} 的 profile`);
    const cleanName = validateProfileName(name);
    if (this._nameTaken(cleanName, id)) {
      throw new HttpError(409, 'profile_name_conflict', `profile 名称已存在：${cleanName}`);
    }
    profile.name = cleanName;
    profile.updatedAt = new Date().toISOString();
    await this._writeRegistry();
    return { ...profile };
  }

  /**
   * 从注册表移除（不删 default、不删目录）；写注册表失败则回滚内存。
   * @returns {Promise<{id:string,name:string,createdAt:string,updatedAt:string}>}
   */
  async removeProfile(id) {
    validateProfileId(id);
    if (id === DEFAULT_PROFILE_ID) {
      throw badRequest('default_profile_protected', '默认 profile 不可删除');
    }
    const index = this.profiles.findIndex((profile) => profile.id === id);
    if (index === -1) throw notFound('profile_not_found', `没有 id 为 ${String(id).slice(0, 64)} 的 profile`);
    const [removed] = this.profiles.splice(index, 1);
    try {
      await this._writeRegistry();
    } catch (err) {
      this.profiles.splice(index, 0, removed);
      throw err;
    }
    return { ...removed };
  }

  /** 删除 profile 目录（含 playlists/covers/占位）；绝不触碰 profile roots 指向的用户目录 */
  async deleteProfileDirectory(id) {
    validateProfileId(id);
    if (id === DEFAULT_PROFILE_ID) {
      throw badRequest('default_profile_protected', '默认 profile 不可删除');
    }
    await fsp.rm(this.profileDirPath(id), { recursive: true, force: true });
  }

  /** 保存全局 server 配置（调用方用 serialize 串行） */
  async saveServerConfig(server) {
    this.serverConfig = { server };
    await writeJsonAtomic(this.configPath, this.serverConfig);
    return this.serverConfig;
  }
}
