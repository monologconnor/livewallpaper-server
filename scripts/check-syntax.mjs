// Zero-dependency syntax lint: `node --check` every server/test/browser JS file.
// Usage: npm run lint (or node scripts/check-syntax.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'dist', 'coverage']);
const EXT = new Set(['.mjs', '.js']);
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && EXT.has(path.extname(entry.name))) files.push(full);
  }
}
for (const name of ['server.mjs']) {
  const full = path.join(ROOT, name);
  if (fs.existsSync(full)) files.push(full);
}
for (const dir of ['lib', 'public', 'scripts', 'test']) {
  const full = path.join(ROOT, dir);
  if (fs.existsSync(full)) walk(full);
}
files.sort();
let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    failed += 1;
    console.error(`LINT_FAIL ${path.relative(ROOT, file)}`);
  }
}
if (failed > 0) {
  console.error(`lint failed: ${failed}/${files.length}`);
  process.exit(1);
}
console.log(`lint ok: ${files.length} files`);
