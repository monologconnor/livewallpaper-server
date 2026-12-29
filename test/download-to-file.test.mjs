// R61.11 回归：downloadToFile 流式落盘 / Range 断点续传 / 安全重下 / 413 预检（本地 HTTP，无外网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { initNetworkSettings } from '../lib/network-settings.mjs';
import { downloadToFile } from '../lib/http-client.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lw-dl-test-'));
await initNetworkSettings(tmp, { env: {} });

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, url: `http://127.0.0.1:${port}` };
}

test.after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

test('Range 断流后续传：从已完成字节继续，最终文件逐字节一致', async () => {
  const payload = crypto.randomBytes(512 * 1024);
  const breakAt = 256 * 1024;
  const ranges = [];
  let first = true;
  const { server, url } = await startServer((req, res) => {
    if (req.url !== '/file') { res.writeHead(404); res.end('no'); return; }
    ranges.push(req.headers.range || '');
    if (first) {
      first = false;
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(payload.length) });
      res.write(payload.subarray(0, breakAt), () => setTimeout(() => res.destroy(), 15));
      return;
    }
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    if (start > 0) {
      res.writeHead(206, {
        'Content-Type': 'application/zip',
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'Content-Length': String(payload.length - start),
      });
      res.end(payload.subarray(start));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(payload.length) });
      res.end(payload);
    }
  });
  try {
    const filePath = path.join(tmp, 'resume.zip');
    const result = await downloadToFile(`${url}/file`, {
      filePath, maxBytes: 2 * 1024 * 1024, timeoutMs: 10000, maxAttempts: 4, retryDelayMs: 5,
    });
    assert.equal(result.size, payload.length);
    assert.ok(result.resumedBytes > 0);
    assert.ok(result.attempts >= 2);
    assert.equal(ranges[0], '');
    assert.match(ranges[1], new RegExp(`^bytes=${breakAt}-$`));
    assert.equal(payload.compare(await fs.readFile(filePath)), 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('服务器忽略 Range 返回 200：截断重写，不拼接重复内容', async () => {
  const payload = crypto.randomBytes(256 * 1024);
  const ranges = [];
  let first = true;
  const { server, url } = await startServer((req, res) => {
    ranges.push(req.headers.range || '');
    if (first) {
      first = false;
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(payload.length) });
      res.write(payload.subarray(0, 64 * 1024), () => setTimeout(() => res.destroy(), 15));
      return;
    }
    // 故意忽略 Range，返回完整 200
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(payload.length) });
    res.end(payload);
  });
  try {
    const filePath = path.join(tmp, 'restart.zip');
    const result = await downloadToFile(`${url}/file`, {
      filePath, maxBytes: 2 * 1024 * 1024, timeoutMs: 10000, maxAttempts: 4, retryDelayMs: 5,
    });
    assert.equal(result.size, payload.length);
    assert.equal(result.resumedBytes, 0);
    assert.equal(ranges.length, 2);
    assert.match(ranges[1], /^bytes=/);
    assert.equal(payload.compare(await fs.readFile(filePath)), 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Content-Length 超 maxBytes：读体前 413 download_too_large，不创建文件', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': '100000' });
    res.end(Buffer.alloc(100000));
  });
  try {
    const filePath = path.join(tmp, 'too-big.zip');
    await assert.rejects(
      () => downloadToFile(`${url}/file`, { filePath, maxBytes: 1024, timeoutMs: 5000, maxAttempts: 2, retryDelayMs: 1 }),
      (err) => err.status === 413 && err.code === 'download_too_large',
    );
    assert.equal(hits, 1);
    await assert.rejects(() => fs.access(filePath));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('403 映射 upstream_forbidden 不重试（供 deferred 刷新）', async () => {
  let hits = 0;
  const { server, url } = await startServer((req, res) => {
    hits += 1;
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('no');
  });
  try {
    const filePath = path.join(tmp, 'auth.zip');
    await assert.rejects(
      () => downloadToFile(`${url}/file`, { filePath, maxBytes: 1024, timeoutMs: 5000, maxAttempts: 3, retryDelayMs: 1 }),
      (err) => err.code === 'upstream_forbidden' && err.status === 502,
    );
    assert.equal(hits, 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
