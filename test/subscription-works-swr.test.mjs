// R61.13 A：works() stale-while-revalidate（过期旧缓存立即返回 + 后台单飞 sync）与 _doSync 并行启动。
// 全部使用合成订阅/作品与临时目录，不访问真实站点/账号。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SubscriptionService, makeSubscriptionId } from '../lib/subscriptions.mjs';
import { HttpError } from '../lib/errors.mjs';

const SUB_ID = makeSubscriptionId('kemono', 'patreon:7001');
const OLD_FETCHED_AT = '2000-01-01T00:00:00.000Z';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeWork(sourceId, title) {
  return {
    id: `kemono:patreon:${sourceId}`, source: 'kemono', sourceId: String(sourceId), postId: String(sourceId), service: 'patreon', userId: '7001',
    title, author: 'Synth Author', authorId: '7001', sourceUrl: '', pageCount: 1,
    pages: [{ page: 0, originalUrl: 'http://127.0.0.1:1/synthetic.jpg', regularUrl: null, ext: 'jpg', originalName: 'synthetic.jpg', quality: 'original' }],
    pagesComplete: true, archives: [], unsupportedArchives: [], hasArchives: false, archiveCount: 0, archiveIncluded: false, archivesIncluded: [], duplicateDirectCount: 0,
    tags: [], xRestrict: 0, r18: false, isR18: false, workType: 'post',
    createTime: '2026-01-01T00:00:00.000Z', published: '2026-01-01T00:00:00.000Z',
    supported: true, unsupportedReason: null, liked: false, saved: false, savedAt: null, savedWorkId: null,
  };
}

function normalCache({ fetchedAt = OLD_FETCHED_AT, works = [makeWork('old', 'Synthetic Old Work')], site = 'pawchive', archiveSchema = 2 } = {}) {
  return {
    schema: 1, archiveSchema, subscriptionId: SUB_ID, source: 'kemono', site, target: 'patreon:7001', service: 'patreon', userId: '7001',
    fetchedAt, user: { id: '7001', name: 'Synth Creator', avatar: null }, totalIds: works.length, truncated: false, skipped: [], works,
  };
}

async function makeFixture({ cache = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lw-swr-test-'));
  const profileDir = path.join(dir, 'profile');
  await fsp.mkdir(path.join(profileDir, 'subscription-works'), { recursive: true });
  const id = SUB_ID;
  const subs = [{
    id, source: 'kemono', service: 'patreon', target: 'patreon:7001', userId: '7001', name: 'Synthetic Sub', displayName: 'Synth Creator',
    enabled: true, intervalMin: 60, lastSyncAt: OLD_FETCHED_AT, lastError: null, worksCount: 1,
    createdAt: OLD_FETCHED_AT, updatedAt: OLD_FETCHED_AT,
  }];
  const state = { resolveCalls: 0, listCalls: 0 };
  let hooks = {
    resolve: async () => ({ id: '7001', name: 'Synth Creator', avatar: null }),
    list: async () => ({ works: [makeWork('new', 'Synthetic New Work')], totalIds: 1, truncated: false, skipped: [] }),
  };
  const adapter = {
    id: 'kemono', name: 'Kemono', site: 'pawchive',
    limits: { envPrefix: 'KEMONO', cacheTtlMs: 600000 },
    serviceDisplayName: (service) => service,
    resolveCreator: async (...args) => { state.resolveCalls += 1; return hooks.resolve(...args); },
    listWorks: async (...args) => { state.listCalls += 1; return hooks.list(...args); },
  };
  const runtime = {
    profileId: 'default', removed: false,
    feedStore: {
      snapshot(kind) { return kind === 'subscriptions' ? subs.map((s) => ({ ...s })) : []; },
      async set(kind, items) { if (kind === 'subscriptions') { subs.length = 0; subs.push(...items.map((s) => ({ ...s }))); } },
    },
    state: { wallpapers: new Map() },
    lock: { run: async (fn) => fn() },
  };
  const api = {
    registry: { profileDirPath: () => profileDir, getProfile: () => true },
    ensureScanned: async () => {},
  };
  const svc = new SubscriptionService({ api, runtime, adapters: new Map([['kemono', adapter]]), warn: () => {} });
  const cacheFile = svc._cachePath(id);
  if (cache !== null) await fsp.writeFile(cacheFile, JSON.stringify(cache));
  return {
    dir, id, svc, state,
    getSubs: () => subs,
    setHooks: (next) => { hooks = { ...hooks, ...next }; },
    writeCache: async (next) => { await fsp.writeFile(cacheFile, JSON.stringify(next)); },
    cleanup: async () => { await fsp.rm(dir, { recursive: true, force: true }); },
  };
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(10);
  }
  throw new Error('waitFor timeout');
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

test('works()：TTL 过期立即返回旧缓存并后台单飞 sync，完成后缓存更新', async () => {
  const fx = await makeFixture({ cache: normalCache() });
  try {
    const gate = deferred();
    fx.setHooks({ list: async () => { await gate.promise; return { works: [makeWork('new', 'Synthetic New Work')], totalIds: 1, truncated: false, skipped: [] }; } });
    const t0 = Date.now();
    const [r1, r2, r3] = await withTimeout(Promise.all([fx.svc.works(fx.id), fx.svc.works(fx.id), fx.svc.works(fx.id)]), 1500, '过期缓存应立即返回旧数据（SWR）');
    assert.ok(Date.now() - t0 < 1200, '旧缓存应立即返回，不等待后台 sync');
    for (const res of [r1, r2, r3]) {
      assert.equal(res.stale, true);
      assert.equal(res.items[0].title, 'Synthetic Old Work');
      assert.equal(res.error, null);
    }
    await waitFor(() => fx.state.listCalls === 1 && fx.state.resolveCalls === 1);
    // 连续页面请求在飞时复用同一 sync：3 个 works 只触发 1 次 creator/列表拉取
    assert.equal(fx.state.listCalls, 1);
    assert.equal(fx.state.resolveCalls, 1);
    assert.equal(fx.svc._syncing.size, 1);
    gate.resolve();
    await waitFor(async () => (await fx.svc.works(fx.id)).items[0].title === 'Synthetic New Work');
    const fresh = await fx.svc.works(fx.id);
    assert.equal(fresh.stale, false);
    assert.equal(fresh.error, null);
    assert.equal(fresh.items[0].title, 'Synthetic New Work');
    assert.equal(fx.state.listCalls, 1);
    assert.equal(fx.state.resolveCalls, 1);
    assert.equal(fx.svc._syncing.size, 0);
    const cache = await fx.svc._readCache(fx.id);
    assert.equal(cache.works[0].title, 'Synthetic New Work');
    assert.ok(Date.parse(cache.fetchedAt) > Date.parse('2026-01-01T00:00:00.000Z'));
  } finally {
    await fx.cleanup();
  }
});

test('works()：后台 sync 失败只写订阅 lastError，不向 works 请求抛错，无未处理拒绝', async () => {
  const fx = await makeFixture({ cache: normalCache() });
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    fx.setHooks({ list: async () => { throw new HttpError(502, 'upstream_error', 'synthetic background sync failure'); } });
    const res = await fx.svc.works(fx.id);
    assert.equal(res.stale, true);
    assert.equal(res.items[0].title, 'Synthetic Old Work');
    assert.equal(res.error, null);
    await waitFor(() => fx.getSubs()[0].lastError?.code === 'upstream_error');
    await waitFor(() => fx.svc._syncing.size === 0);
    await sleep(30);
    assert.equal(unhandled.length, 0);
    assert.equal(fx.getSubs()[0].lastError.code, 'upstream_error');
    assert.equal(fx.getSubs()[0].lastError.message, 'synthetic background sync failure');
    // 旧缓存仍可读、不抛错；再次请求仍触发后台同步（失败不变成同步等待/抛错）
    const res2 = await fx.svc.works(fx.id);
    assert.equal(res2.stale, true);
    assert.equal(res2.items[0].title, 'Synthetic Old Work');
    assert.equal(res2.error, null);
    await waitFor(() => fx.state.listCalls === 2 && fx.svc._syncing.size === 0);
    await sleep(20);
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await fx.cleanup();
  }
});

test('works({refresh:true})：仍同步等待，成功更新有效缓存；失败向请求抛错并记录 lastError', async () => {
  const fx = await makeFixture({ cache: normalCache({ fetchedAt: new Date().toISOString() }) });
  try {
    const gate = deferred();
    fx.setHooks({ list: async () => { await gate.promise; return { works: [makeWork('fresh', 'Synthetic Refreshed Work')], totalIds: 1, truncated: false, skipped: [] }; } });
    let settled = false;
    const pending = fx.svc.works(fx.id, { refresh: true }).then((value) => { settled = true; return value; }, (err) => { settled = true; throw err; });
    await waitFor(() => fx.state.listCalls === 1);
    await sleep(40);
    assert.equal(settled, false, 'refresh=1 必须等待 sync 完成');
    gate.resolve();
    const res = await pending;
    assert.equal(res.stale, false);
    assert.equal(res.items[0].title, 'Synthetic Refreshed Work');
    assert.equal(fx.state.listCalls, 1);
    // 显式 refresh 失败：即使已有缓存也抛错
    fx.setHooks({ list: async () => { throw new HttpError(502, 'upstream_error', 'synthetic refresh failure'); } });
    await assert.rejects(
      () => fx.svc.works(fx.id, { refresh: true }),
      (err) => err instanceof HttpError && err.code === 'upstream_error' && /synthetic refresh failure/.test(err.message),
    );
    assert.equal(fx.getSubs()[0].lastError.code, 'upstream_error');
    assert.equal(fx.state.listCalls, 2);
    assert.equal(fx.svc._syncing.size, 0);
  } finally {
    await fx.cleanup();
  }
});

test('works()：无缓存 / siteMismatch / archiveSchemaStale 仍同步等待（只做 SWR 的是仅 TTL 过期的普通缓存）', async () => {
  const scenarios = [
    ['无缓存', null],
    ['siteMismatch', normalCache({ fetchedAt: new Date().toISOString(), site: 'kemono' })],
    ['archiveSchemaStale', normalCache({ fetchedAt: new Date().toISOString(), archiveSchema: 1 })],
  ];
  for (const [label, cache] of scenarios) {
    const fx = await makeFixture({ cache });
    try {
      const gate = deferred();
      fx.setHooks({ list: async () => { await gate.promise; return { works: [makeWork('waited', 'Synthetic Waited Work')], totalIds: 1, truncated: false, skipped: [] }; } });
      let settled = false;
      const pending = fx.svc.works(fx.id).then((value) => { settled = true; return value; }, (err) => { settled = true; throw err; });
      await waitFor(() => fx.state.listCalls === 1);
      await sleep(35);
      assert.equal(settled, false, `${label}：必须等待 sync`);
      gate.resolve();
      const res = await pending;
      assert.equal(res.stale, false, label);
      assert.equal(res.items[0].title, 'Synthetic Waited Work', label);
      assert.equal(fx.state.listCalls, 1, label);
    } finally {
      await fx.cleanup();
    }
  }
});

test('works()：普通缓存未过期不触发 sync，返回缓存且 stale=false', async () => {
  const fx = await makeFixture({ cache: normalCache({ fetchedAt: new Date().toISOString() }) });
  try {
    fx.setHooks({ list: async () => { throw new Error('不应触发 sync'); } });
    const res = await fx.svc.works(fx.id);
    assert.equal(res.stale, false);
    assert.equal(res.items[0].title, 'Synthetic Old Work');
    assert.equal(fx.state.listCalls, 0);
    assert.equal(fx.svc._syncing.size, 0);
  } finally {
    await fx.cleanup();
  }
});

test('_doSync：resolveCreator 与 listWorks 并行启动（任一返回前两者都已调用），结果字段不变', async () => {
  const fx = await makeFixture({ cache: null });
  try {
    const resolveGate = deferred();
    const listGate = deferred();
    fx.setHooks({
      resolve: async () => { await resolveGate.promise; return { id: '7001', name: 'Synth Creator', avatar: null }; },
      list: async () => { await listGate.promise; return { works: [makeWork('par', 'Synthetic Parallel Work')], totalIds: 1, truncated: false, skipped: [] }; },
    });
    const pending = fx.svc.sync(fx.id);
    await waitFor(() => fx.state.resolveCalls === 1 && fx.state.listCalls === 1);
    assert.equal(fx.state.resolveCalls, 1);
    assert.equal(fx.state.listCalls, 1);
    resolveGate.resolve();
    listGate.resolve();
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(res.total, 1);
    assert.equal(res.totalIds, 1);
    assert.equal(res.skipped.length, 0);
    assert.equal(res.subscription.displayName, 'Synth Creator');
    assert.equal(fx.getSubs()[0].displayName, 'Synth Creator');
    assert.equal(fx.getSubs()[0].lastError, null);
    const cache = await fx.svc._readCache(fx.id);
    assert.equal(cache.works[0].title, 'Synthetic Parallel Work');
    assert.equal(cache.works[0].createTime, '2026-01-01T00:00:00.000Z');
  } finally {
    await fx.cleanup();
  }
});
