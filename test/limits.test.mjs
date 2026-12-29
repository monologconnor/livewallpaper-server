// R61.11 契约回归：R61.9 解限默认值/上限夹紧 与图片 magic。
import test from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionService, sniffImageExt, makeSubscriptionId } from '../lib/subscriptions.mjs';

const GiB = 1024 * 1024 * 1024;
const KEYS = [
  'KEMONO_MAX_ARCHIVE_BYTES', 'KEMONO_MAX_ARCHIVE_UNCOMPRESSED_BYTES', 'KEMONO_MAX_ARCHIVE_ENTRIES',
  'KEMONO_MAX_PAGES', 'KEMONO_ARCHIVE_TIMEOUT_MS', 'KEMONO_ARCHIVE_DISK_RESERVE_BYTES',
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
test.afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
function limits() {
  const svc = Object.create(SubscriptionService.prototype);
  svc.adapters = new Map([['kemono', { limits: {
    envPrefix: 'KEMONO', cacheTtlMs: 600000, maxPages: 2000, maxArchiveBytes: 2 * GiB,
    maxArchiveEntries: 2000, maxArchiveUncompressedBytes: 2 * GiB, archiveTimeoutMs: 30 * 60 * 1000,
    archiveDiskReserveBytes: 64 * 1024 * 1024,
  } }]]);
  return svc._limitsFor('kemono');
}

test('R61.9 默认限额允许真实 1.59GB/731 条目/730 图', () => {
  for (const k of KEYS) delete process.env[k];
  const l = limits();
  assert.equal(l.maxArchiveBytes, 2 * GiB);
  assert.equal(l.maxArchiveUncompressedBytes, 2 * GiB);
  assert.equal(l.maxArchiveEntries, 2000);
  assert.equal(l.maxPages, 2000);
  assert.equal(l.archiveTimeoutMs, 30 * 60 * 1000);
  assert.equal(l.archiveDiskReserveBytes, 64 * 1024 * 1024);
  assert.ok(l.maxArchiveBytes >= 1594002048);
  assert.ok(l.maxArchiveUncompressedBytes >= 1593974897);
  assert.ok(l.maxPages >= 731);
});

test('env 覆盖与上限夹紧（8GiB/16GiB/200000/5000/6h）', () => {
  process.env.KEMONO_MAX_ARCHIVE_BYTES = String(3 * GiB);
  process.env.KEMONO_MAX_ARCHIVE_UNCOMPRESSED_BYTES = '999999999999999';
  process.env.KEMONO_MAX_ARCHIVE_ENTRIES = '900000';
  process.env.KEMONO_MAX_PAGES = '99999';
  process.env.KEMONO_ARCHIVE_TIMEOUT_MS = '999999999';
  const l = limits();
  assert.equal(l.maxArchiveBytes, 3 * GiB);
  assert.equal(l.maxArchiveUncompressedBytes, 16 * GiB);
  assert.equal(l.maxArchiveEntries, 200000);
  assert.equal(l.maxPages, 5000);
  assert.equal(l.archiveTimeoutMs, 6 * 60 * 60 * 1000);
});

test('图片 magic 与 subscription id 稳定', () => {
  assert.equal(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpg');
  assert.equal(sniffImageExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'png');
  assert.equal(sniffImageExt(Buffer.from('not-an-image!!', 'utf8')), null);
  assert.match(makeSubscriptionId('patreon:146566587'), /^sub_[0-9a-f]{12}$/);
  assert.equal(makeSubscriptionId('patreon:146566587'), makeSubscriptionId('patreon:146566587'));
});
