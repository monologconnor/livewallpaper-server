// R61.11 最小回归：ZIP 解析/安全/流式解压（零依赖，node:test）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArchiveError, compareArchiveNames, extractZipImages, extractZipImagesToDir } from '../lib/zip-archive.mjs';
import { buildTestZip, PNG_HEAD, JPG_HEAD } from '../test-support/zip.mjs';

const imgPng = (tag) => Buffer.concat([PNG_HEAD, Buffer.from(`png-${tag}`, 'utf8')]);
const imgJpg = (tag) => Buffer.concat([JPG_HEAD, Buffer.from(`jpg-${tag}`, 'utf8')]);

test('compareArchiveNames 自然数字排序', () => {
  const names = ['10.png', '2.png', '1.png', '1 (10).png', '1 (2).png'];
  names.sort(compareArchiveNames);
  assert.deepEqual(names, ['1 (2).png', '1 (10).png', '1.png', '2.png', '10.png']);
});

test('legacy extractZipImages: store/deflate + 忽略目录/隐藏/__MACOSX', () => {
  const zip = buildTestZip([
    { name: 'pack/', data: Buffer.alloc(0), method: 0 },
    { name: 'pack/1.jpg', data: imgJpg('1'), method: 0 },
    { name: 'pack/2.png', data: imgPng('2'), method: 8 },
    { name: '__MACOSX/._1.jpg', data: imgJpg('ignored'), method: 0 },
    { name: '.hidden.png', data: imgPng('ignored'), method: 0 },
    { name: 'pack/readme.txt', data: 'not image', method: 0 },
  ]);
  const out = extractZipImages(zip);
  assert.equal(out.entryCount, 6);
  assert.equal(out.imageEntryCount, 2);
  assert.equal(out.images.length, 2);
  assert.match(out.images[0].name, /1\.jpg/);
  assert.match(out.images[1].name, /2\.png/);
});

test('streaming extractZipImagesToDir: 写盘/CRC/SHA/magic，失败清理 outDir', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lw-zip-test-'));
  try {
    const zipPath = path.join(tmp, 'pack.zip');
    const outDir = path.join(tmp, 'out');
    const zip = buildTestZip([
      { name: 'a/1.png', data: imgPng('one'), method: 8 },
      { name: 'a/2.jpg', data: imgJpg('two'), method: 0 },
      { name: 'a/notes.txt', data: 'ignored', method: 0 },
    ]);
    await fs.writeFile(zipPath, zip);
    const out = await extractZipImagesToDir(zipPath, outDir, { maxEntries: 10, maxUncompressedBytes: 1024 * 1024 });
    assert.equal(out.imageEntryCount, 2);
    assert.equal(out.images.length, 2);
    for (const img of out.images) {
      const data = await fs.readFile(img.filePath);
      assert.equal(data.length, img.size);
      assert.equal(data.length > 0, true);
      assert.equal(img.sha256.length, 64);
    }
    assert.equal(imgPng('one').compare(await fs.readFile(out.images[0].filePath)), 0);
    assert.equal(imgJpg('two').compare(await fs.readFile(out.images[1].filePath)), 0);
    // CRC 错误触发 archive_invalid，且不留下 outDir/临时文件
    const badOut = path.join(tmp, 'bad-out');
    const badPath = path.join(tmp, 'bad.zip');
    await fs.writeFile(badPath, buildTestZip([{ name: 'bad.png', data: imgPng('bad'), crc: 1 }]));
    await assert.rejects(
      () => extractZipImagesToDir(badPath, badOut, { maxEntries: 10, maxUncompressedBytes: 1024 * 1024 }),
      (err) => err instanceof ArchiveError && err.code === 'archive_invalid',
    );
    await assert.rejects(() => fs.access(badOut));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('安全/限额：路径穿越、加密、坏 CRC、条目数与解压上限', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lw-zip-sec-'));
  try {
    const cases = [
      { name: 'traversal', zip: buildTestZip([{ name: '../evil.png', data: imgPng('evil') }]), code: 'archive_invalid' },
      { name: 'encrypted', zip: buildTestZip([{ name: 'a.png', data: imgPng('a'), flags: 1 }]), code: 'archive_unsupported' },
      { name: 'unknown-method', zip: buildTestZip([{ name: 'a.png', data: imgPng('a'), method: 12 }]), code: 'archive_unsupported' },
      { name: 'bad-crc', zip: buildTestZip([{ name: 'a.png', data: imgPng('a'), crc: 12345 }]), code: 'archive_invalid' },
    ];
    for (const c of cases) {
      const zipPath = path.join(tmp, `${c.name}.zip`);
      await fs.writeFile(zipPath, c.zip);
      await assert.rejects(
        () => extractZipImagesToDir(zipPath, path.join(tmp, `${c.name}-out`), { maxEntries: 20, maxUncompressedBytes: 1024 * 1024 }),
        (err) => err instanceof ArchiveError && err.code === c.code,
        c.name,
      );
    }
    const many = buildTestZip([
      { name: 'a.png', data: imgPng('a') },
      { name: 'b.png', data: imgPng('b') },
    ]);
    const manyPath = path.join(tmp, 'many.zip');
    await fs.writeFile(manyPath, many);
    await assert.rejects(
      () => extractZipImagesToDir(manyPath, path.join(tmp, 'many-out'), { maxEntries: 1, maxUncompressedBytes: 1024 * 1024 }),
      (err) => err instanceof ArchiveError && err.code === 'archive_too_large',
    );
    const bigPath = path.join(tmp, 'big.zip');
    await fs.writeFile(bigPath, buildTestZip([{ name: 'big.png', data: Buffer.concat([imgPng('big'), Buffer.alloc(2048)]) }]));
    await assert.rejects(
      () => extractZipImagesToDir(bigPath, path.join(tmp, 'small-out'), { maxEntries: 20, maxUncompressedBytes: 1024 }),
      (err) => err instanceof ArchiveError && err.code === 'archive_too_large',
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});


test('回归：ZIP 条目名含 # / ? 的图片扩展名不被当成 URL 片段/查询（legacy + streaming，按自然排序保留）', async () => {
  const entries = [
    { name: 'pack/set#2.jpg', data: imgJpg('hash-2'), method: 0 },
    { name: 'pack/set#10.jpg', data: imgJpg('hash-10'), method: 8 },
    { name: 'pack/set#1.png', data: imgPng('hash-1'), method: 0 },
    { name: 'pack/query?token=1.jpg', data: imgJpg('query-1'), method: 8 },
    { name: 'pack/query?token=2.png', data: imgPng('query-2'), method: 0 },
    { name: 'pack/plain-3.png', data: imgPng('plain-3'), method: 8 },
    { name: 'pack/notes#1.txt', data: 'not image', method: 0 },
  ];
  const expected = [
    'pack/plain-3.png',
    'pack/query?token=1.jpg',
    'pack/query?token=2.png',
    'pack/set#1.png',
    'pack/set#2.jpg',
    'pack/set#10.jpg',
  ];
  const zip = buildTestZip(entries);

  // legacy extractZipImages（内存路径）
  const legacy = extractZipImages(zip);
  assert.equal(legacy.imageEntryCount, 6);
  assert.equal(legacy.images.length, 6);
  assert.equal(legacy.ignoredEntries, 1);
  assert.deepEqual(legacy.images.slice().sort((a, b) => compareArchiveNames(a.name, b.name)).map((img) => img.path), expected);

  // streaming extractZipImagesToDir（落盘路径）
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lw-zip-name-test-'));
  try {
    const zipPath = path.join(tmp, 'names.zip');
    const outDir = path.join(tmp, 'out');
    await fs.writeFile(zipPath, zip);
    const streamed = await extractZipImagesToDir(zipPath, outDir, { maxEntries: 20, maxUncompressedBytes: 1024 * 1024 });
    assert.equal(streamed.imageEntryCount, 6);
    assert.equal(streamed.images.length, 6);
    assert.equal(streamed.ignoredEntries, 1);
    const sorted = streamed.images.slice().sort((a, b) => compareArchiveNames(a.name, b.name));
    assert.deepEqual(sorted.map((img) => img.path), expected);
    const byPath = new Map(streamed.images.map((img) => [img.path, img]));
    assert.equal(Buffer.compare(await fs.readFile(byPath.get('pack/set#10.jpg').filePath), imgJpg('hash-10')), 0);
    assert.equal(Buffer.compare(await fs.readFile(byPath.get('pack/query?token=2.png').filePath), imgPng('query-2')), 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
