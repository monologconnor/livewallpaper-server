// R61.13 B：Kemono/Pawchive fetchWorks 分页在 PoliteLimiter 内有界并发（本地 HTTP mock，无真实站点）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createKemonoAdapter } from '../lib/sources/kemono.mjs';
import { initNetworkSettings } from '../lib/network-settings.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lw-kemono-page-test-'));
await initNetworkSettings(tmp, { env: {} });
test.after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const USER = '7001';
const POSTS_PATH = `/api/v1/patreon/user/${USER}/posts`;

function makePost(id) {
  return {
    id: String(id), user: USER, service: 'patreon', title: `Synthetic post ${id}`,
    published: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + Number(id) * 1000).toISOString(),
    file: { name: 'synthetic.jpg', path: '/data/synthetic.jpg', server: 'http://127.0.0.1:1' },
    attachments: [], flags: { nsfw: false }, tags: [],
  };
}
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => makePost(from + i));
function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

async function startMock(handler) {
  const state = { inflight: 0, maxInflight: 0, requests: [] };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    if (u.pathname !== POSTS_PATH) { sendJson(res, 404, { error: 'not found' }); return; }
    const o = u.searchParams.get('o') ?? '';
    state.inflight += 1;
    state.maxInflight = Math.max(state.maxInflight, state.inflight);
    state.requests.push(o);
    let done = false;
    const finish = () => { if (done) return; done = true; state.inflight -= 1; };
    res.on('finish', finish);
    res.on('close', finish);
    try { await handler(o, res, state); } catch { sendJson(res, 500, { error: 'mock handler failure' }); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, state,
    close: async () => { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

function makeAdapter(base, envExtra = {}, warn = () => {}) {
  return createKemonoAdapter({
    dataDir: tmp, warn,
    env: {
      KEMONO_BASE_URL: base, KEMONO_FILE_BASE: base, KEMONO_SITE: 'pawchive',
      KEMONO_MIN_INTERVAL_MS: '0', KEMONO_MAX_CONCURRENCY: '3', KEMONO_MAX_RETRIES: '0',
      KEMONO_TIMEOUT_MS: '5000', KEMONO_RETRY_BASE_MS: '1', KEMONO_RETRY_AFTER_MAX_MS: '5', KEMONO_MAX_POSTS: '500',
      ...envExtra,
    },
  });
}

test('默认限速参数不降低：Pawchive maxConcurrency=3、minIntervalMs=1000（未被分页并发改动）', () => {
  const adapter = createKemonoAdapter({
    dataDir: tmp, warn: () => {},
    env: { KEMONO_BASE_URL: 'http://127.0.0.1:1', KEMONO_FILE_BASE: 'http://127.0.0.1:1', KEMONO_SITE: 'pawchive' },
  });
  assert.equal(adapter.rateLimit.maxConcurrency, 3);
  assert.equal(adapter.rateLimit.minIntervalMs, 1000);
});

test('多页分页在 limiter 内有界并发：maxInflight ≥2 且 ≤3，探测/空页结束、去重、按 createTime 排序完整', async () => {
  const pages = {
    '': [makePost(900), makePost(100)],
    '0': [...ids(100, 123), makePost(100), makePost(105)],
    '50': [...ids(200, 223), makePost(210)],
    '100': ids(300, 323),
    '150': ids(400, 423),
    '200': [],
    '250': [makePost(999)], // 空页(200)之后的结果必须忽略
  };
  const mock = await startMock(async (o, res) => {
    await sleep(70);
    sendJson(res, 200, Object.prototype.hasOwnProperty.call(pages, o) ? pages[o] : []);
  });
  try {
    const adapter = makeAdapter(mock.base);
    const out = await adapter.fetchWorks(`patreon:${USER}`);
    const expected = [...new Set([900, 100, ...Array.from({ length: 24 }, (_, i) => 100 + i), ...Array.from({ length: 24 }, (_, i) => 200 + i), ...Array.from({ length: 24 }, (_, i) => 300 + i), ...Array.from({ length: 24 }, (_, i) => 400 + i)])]
      .sort((a, b) => b - a).map(String);
    assert.deepEqual(out.works.map((w) => w.sourceId), expected);
    assert.equal(out.works.length, 97);
    assert.equal(out.totalIds, 97);
    assert.equal(out.truncated, false);
    assert.deepEqual(out.skipped, []);
    assert.equal(new Set(out.works.map((w) => w.sourceId)).size, 97);
    assert.ok(mock.state.maxInflight >= 2, `期望并发 ≥2，实际 ${mock.state.maxInflight}`);
    assert.ok(mock.state.maxInflight <= 3, `期望并发 ≤3，实际 ${mock.state.maxInflight}`);
    assert.equal(mock.state.inflight, 0);
    assert.ok(mock.state.requests.includes(''), '应探测 o=(空)');
    assert.ok(mock.state.requests.includes('0') && mock.state.requests.includes('50') && mock.state.requests.includes('100'));
    assert.equal(mock.state.requests.filter((x) => x === '250').length, 1, '仅预取一次 o=250（结果因 o=200 空页被忽略）');
    assert.ok(!mock.state.requests.includes('300'), '空页终止后不应继续请求后续窗口');
  } finally {
    await mock.close();
  }
});

test('配置并发上限 2：多页并发数 ≥2 且不超过 2', async () => {
  const pages = { '': [], '0': ids(10, 12), '50': ids(20, 22), '100': ids(30, 32), '150': ids(40, 42), '200': [] };
  const mock = await startMock(async (o, res) => {
    await sleep(60);
    sendJson(res, 200, Object.prototype.hasOwnProperty.call(pages, o) ? pages[o] : []);
  });
  try {
    const adapter = makeAdapter(mock.base, { KEMONO_MAX_CONCURRENCY: '2' });
    const out = await adapter.fetchWorks(`patreon:${USER}`);
    assert.equal(out.works.length, 12);
    assert.equal(mock.state.maxInflight, 2);
    assert.ok(mock.state.requests.length >= 3);
  } finally {
    await mock.close();
  }
});

test('offset_exceeded 正常结束：同窗口后续页的 500 不抛出，前面作品保留', async () => {
  const mock = await startMock(async (o, res) => {
    await sleep(60);
    if (o === '') return sendJson(res, 200, []);
    if (o === '0') return sendJson(res, 200, ids(10, 19));
    if (o === '50') return sendJson(res, 400, { error: 'Offset 50 is bigger than total count 10.' });
    if (o === '100') return sendJson(res, 500, { error: 'synthetic fatal after terminal' });
    return sendJson(res, 200, []);
  });
  try {
    const adapter = makeAdapter(mock.base);
    const out = await adapter.fetchWorks(`patreon:${USER}`);
    assert.deepEqual(out.works.map((w) => w.sourceId), Array.from({ length: 10 }, (_, i) => String(19 - i)));
    assert.equal(out.totalIds, 10);
    assert.ok(mock.state.maxInflight >= 2, 'offset_exceeded 场景仍应有分页并发');
    // o=100 的失败发生在 offset_exceeded 之后：已被并发预取但结果被忽略
    assert.ok(mock.state.requests.includes('100'));
  } finally {
    await mock.close();
  }
});

test('空页正常结束：同窗口更晚页返回的数据被忽略', async () => {
  const mock = await startMock(async (o, res) => {
    await sleep(60);
    if (o === '') return sendJson(res, 200, []);
    if (o === '0') return sendJson(res, 200, ids(10, 12));
    if (o === '50') return sendJson(res, 200, []);
    if (o === '100') return sendJson(res, 200, [makePost(999)]);
    return sendJson(res, 200, []);
  });
  try {
    const adapter = makeAdapter(mock.base);
    const out = await adapter.fetchWorks(`patreon:${USER}`);
    assert.deepEqual(out.works.map((w) => w.sourceId), ['12', '11', '10']);
    assert.ok(mock.state.requests.includes('100'));
  } finally {
    await mock.close();
  }
});

test('致命错误传播：分页 500 以 upstream_error 拒绝，不静默返回部分结果', async () => {
  const mock = await startMock(async (o, res) => {
    await sleep(50);
    if (o === '') return sendJson(res, 200, []);
    if (o === '0') return sendJson(res, 200, ids(20, 21));
    if (o === '50') return sendJson(res, 500, { error: 'synthetic fatal page error' });
    if (o === '100') return sendJson(res, 200, [makePost(999)]);
    return sendJson(res, 200, []);
  });
  try {
    const adapter = makeAdapter(mock.base);
    await assert.rejects(
      () => adapter.fetchWorks(`patreon:${USER}`),
      (err) => err && err.code === 'upstream_error',
    );
  } finally {
    await mock.close();
  }
});

test('maxWorks 截断语义不变：保留达到上限前已处理的前 N 个再按日期排序，truncated=true', async () => {
  const mock = await startMock(async (o, res) => {
    await sleep(30);
    if (o === '') return sendJson(res, 200, []);
    if (o === '0') return sendJson(res, 200, ids(1, 10));
    if (o === '50') return sendJson(res, 200, ids(11, 20));
    return sendJson(res, 200, []);
  });
  try {
    const adapter = makeAdapter(mock.base, { KEMONO_MAX_POSTS: '3' });
    const out = await adapter.fetchWorks(`patreon:${USER}`);
    assert.equal(out.works.length, 3);
    assert.equal(out.totalIds, 3);
    assert.equal(out.truncated, true);
    assert.deepEqual(out.works.map((w) => w.sourceId), ['3', '2', '1'], '与原串行一致：先取页内前 3 个（1,2,3）再按日期倒序');
    // 窗口预取可能已发出 o=50 请求，但其结果必须因 maxWorks 截断而未被处理
    assert.equal(mock.state.inflight, 0);
  } finally {
    await mock.close();
  }
});
