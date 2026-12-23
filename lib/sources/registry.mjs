// 来源适配器注册表（内置来源适配器插件机制）。
//
// 内置适配器：lib/sources/pixiv.mjs、lib/sources/kemono.mjs（server.mjs 启动时 create*Adapter + registerSource）。
// 本模块只做注册/查询/可序列化元数据（id/name/displayName/services/capabilities/authRequired/available）；
// 零依赖、零网络请求、不读取凭证、不打印敏感信息。凭证由各适配器自行从 env/凭证文件读取，绝不进注册表/API。
//
// ---------------------------------------------------------------- SourceAdapter 契约（SubscriptionService 只依赖以下成员）
// 元数据（必须）：
//   id: string                     稳定标识：小写字母/数字开头，允许 - 与 _，1-32 位（如 'pixiv' / 'kemono'）
//   name: string                   展示名（1-64 字符）
//   displayName?: string           展示名（默认同 name）
//   description?: string           说明（<=200）
//   capabilities?: string[]        能力标签（如 subscribe / browse / like / thumbnail）
//   services?: string[]            支持的子服务列表（Kemono: ['patreon','fanbox',...]；Pixiv: []）
//   authRequired?: boolean         是否必须登录凭证（两者均为 false：公开内容匿名可读，受限内容按需报错）
//   available?: boolean|()=>boolean 是否可用（默认 true）
//
// 目标解析 / 元数据 / 抓取（必须）：
//   parseTarget(input, body?) -> { target, userId, service? }  校验并规范化用户输入；非法抛 HttpError(400, invalid_target/invalid_post_url/unsupported_service)
//   resolveCreator(targetInfo) -> { id, name, avatar }         解析创作者/用户资料（别名 resolveUser 保留兼容）
//   listWorks(targetInfo) -> { works, totalIds, truncated, skipped }   拉取作品列表（别名 fetchWorks）
//   getWorkDetail(targetInfo, sourceId, {author?}) -> Work     重新拉取单个作品详情（别名 fetchWorkDetail / Pixiv fetchIllustWork）
//   workIdFor(targetInfo, sourceId) -> string                 全局稳定 Work id（pixiv:<id> / kemono:<service>:<postId>）
//   workDirFor(targetInfo, sourceId) -> string                落盘目录名（pixiv_<id> / kemono_<service>_<postId>），只允许 [A-Za-z0-9_-]
//   sourceUrlFor(targetInfo, sourceId) -> string              原作品页 URL
//   isValidSourceId(id) -> boolean                            作品 sourceId 格式校验
//   downloadAsset(url, {maxBytes, timeoutMs?}) -> {buffer, contentType}  下载图片/资源（别名 downloadBinary；超限抛 download_too_large）
//   authConfigured() -> boolean                               是否已配置凭证（不返回凭证内容）
//   status() -> { available, authConfigured, ... }            给 /api/sources.sourceStatus 用（可含 services）
//   serviceDisplayName?(service) -> string                    子服务展示名（Kemono: patreon -> Patreon）
//   creatorFallbackName?(targetInfo) -> string               用户/创作者无名称时的回退展示名
//
// 错误码由适配器自行映射（不带凭证/请求头）：invalid_target/invalid_post_url/unsupported_service（400）、
// user_not_found/creator_not_found/work_not_found（404）、auth_required（403，Pixiv）、cloudflare_blocked（502，Kemono）、
// rate_limited（429）、upstream_timeout（504）、upstream_error/upstream_unreachable/upstream_bad_response/upstream_forbidden（502）、
// download_too_large（413）、invalid_image（400）等；SubscriptionService 只做通用 passthrough/任务映射。
//
// 新增来源（如未来可选的 rss 适配器）只需：新建 lib/sources/<id>.mjs 实现上述成员 → server.mjs registerSource 并加入
// sourceAdapters Map。客户端通过 /api/sources + /api/subscriptions/parse 发现与识别来源，不需要改客户端硬编码。

/** 适配器 id：小写字母/数字开头，允许 - 与 _，1-32 位 */
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 适配器 name 长度上限 */
const SOURCE_NAME_MAX = 64;
/** 描述长度上限 */
const SOURCE_DESC_MAX = 200;
/** 能力标签格式 */
const CAPABILITY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/** 子服务名格式（Kemono service 等） */
const SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** 内部注册表：id -> adapter（保持注册顺序） */
const registry = new Map();

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 取适配器的可序列化元数据（绝不包含函数/凭证），用于 listSources() 与 /api/sources 透出 */
function describeSource(adapter) {
  const services = [];
  if (Array.isArray(adapter.services)) {
    for (const item of adapter.services) {
      const svc = cleanText(item).toLowerCase();
      if (svc && SERVICE_RE.test(svc) && !services.includes(svc)) services.push(svc);
    }
  }
  const available = typeof adapter.available === 'function' ? adapter.available() !== false : adapter.available !== false;
  const authConfigured = typeof adapter.authConfigured === 'function' ? adapter.authConfigured() === true : false;
  return {
    id: adapter.id,
    name: adapter.name,
    displayName: adapter.displayName || adapter.name,
    description: adapter.description || '',
    capabilities: Array.isArray(adapter.capabilities) ? [...adapter.capabilities] : [],
    services,
    authRequired: adapter.authRequired === true,
    available,
    authConfigured,
  };
}

/**
 * 注册来源适配器。校验 id/name（可选元数据宽松规范化）；重复 id 抛错。
 * @param {{id:string,name:string,displayName?:string,description?:string,capabilities?:string[],services?:string[],authRequired?:boolean,available?:boolean|(()=>boolean)}} adapter
 * @returns {object} 可序列化元数据（describeSource）
 */
export function registerSource(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('source adapter 必须是对象');
  }
  const id = cleanText(adapter.id);
  const name = cleanText(adapter.name);
  if (!SOURCE_ID_RE.test(id)) {
    throw new Error(`source adapter.id 非法：${id || '（空）'}（需小写字母/数字开头，允许 - 和 _，1-32 位）`);
  }
  if (!name || name.length > SOURCE_NAME_MAX) {
    throw new Error(`source adapter.name 不能为空且不超过 ${SOURCE_NAME_MAX} 字符`);
  }
  if (registry.has(id)) {
    throw new Error(`source adapter 重复注册：${id}`);
  }

  let description = cleanText(adapter.description);
  if (description.length > SOURCE_DESC_MAX) description = description.slice(0, SOURCE_DESC_MAX);

  const capabilities = [];
  if (Array.isArray(adapter.capabilities)) {
    for (const item of adapter.capabilities) {
      const cap = cleanText(item);
      if (!cap || !CAPABILITY_RE.test(cap) || capabilities.includes(cap)) continue;
      capabilities.push(cap);
    }
  }

  // 保存原始适配器对象（保留全部方法），元数据按白名单校验
  const record = {
    ...adapter,
    id,
    name,
    displayName: cleanText(adapter.displayName) || name,
    description,
    capabilities,
    services: Array.isArray(adapter.services) ? [...adapter.services] : [],
    authRequired: adapter.authRequired === true,
  };
  registry.set(id, record);
  return describeSource(record);
}

/**
 * 按 id 取适配器（含其函数）；未注册返回 null。
 * @param {string} id
 */
export function getSource(id) {
  return registry.get(cleanText(id).toLowerCase()) || null;
}

/**
 * 列出已注册适配器的可序列化元数据（保持注册顺序）。
 * 不返回函数、不返回任何凭证。
 */
export function listSources() {
  return [...registry.values()].map(describeSource);
}

/** 仅测试用：清空注册表（避免测试之间互相污染）；生产代码不调用 */
export function clearSourcesForTest() {
  registry.clear();
}
