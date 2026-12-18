// 来源适配器注册表（R33a 预埋，空注册表）。
//
// 本模块只定义适配器接口约定与注册/查询函数：
//   - 初始注册表为空数组，不注册任何内置来源（pixiv/RSS/X/IG/kemono 等均不注册）；
//   - 零依赖、零网络请求、零凭证/登录态、不读取环境变量密钥、不写敏感日志；
//   - 本单（33a）不调用 registerSource，真实适配器由后续 R33 任务实现后接入。
//
// SourceAdapter 接口约定（供后续实现参考，33a 仅校验 id/name）：
//   {
//     id: string,            // 稳定标识：小写字母/数字开头，允许 - 与 _，1-32 位
//     name: string,          // 展示名，1-64 字符
//     description?: string,  // 可选说明
//     capabilities?: string[], // 可选能力标签（如 'list' / 'fetch' / 'subscribe'）
//     list?: Function,       // 可选：拉取来源候选列表（后续实现）
//     fetch?: Function,      // 可选：按需取回媒体（后续实现）
//   }
// 凭证绝不写入注册表/占位存储，也不随 listSources() 透出。

/** 适配器 id：小写字母/数字开头，允许 - 与 _，1-32 位 */
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 适配器 name 长度上限 */
const SOURCE_NAME_MAX = 64;
/** 描述长度上限 */
const SOURCE_DESC_MAX = 200;
/** 能力标签格式 */
const CAPABILITY_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** 内部注册表：id -> adapter（保持注册顺序） */
const registry = new Map();

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 取适配器的可序列化元数据（绝不包含函数/凭证），用于 listSources() 与 API 透出 */
function describeSource(adapter) {
  return {
    id: adapter.id,
    name: adapter.name,
    description: adapter.description || '',
    capabilities: Array.isArray(adapter.capabilities) ? [...adapter.capabilities] : [],
  };
}

/**
 * 注册来源适配器。仅校验 id/name（可选字段做宽松规范化）；重复 id 抛错。
 * 33a 不调用本函数注册任何内置来源。
 * @param {{id:string,name:string,description?:string,capabilities?:string[]}} adapter
 * @returns {{id:string,name:string,description:string,capabilities:string[]}}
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

  // 保存原始适配器对象（保留 list/fetch 等函数供后续实现使用），但只按白名单校验元数据
  const record = {
    ...adapter,
    id,
    name,
    description,
    capabilities,
  };
  registry.set(id, record);
  return describeSource(record);
}

/**
 * 按 id 取适配器（含其函数）；未注册返回 null。
 * @param {string} id
 */
export function getSource(id) {
  return registry.get(cleanText(id)) || null;
}

/**
 * 列出已注册适配器的可序列化元数据（初始为空数组 []）。
 * 不返回函数、不返回任何凭证。
 */
export function listSources() {
  return [...registry.values()].map(describeSource);
}

/** 仅测试用：清空注册表（避免测试之间互相污染）；生产代码不调用 */
export function clearSourcesForTest() {
  registry.clear();
}
