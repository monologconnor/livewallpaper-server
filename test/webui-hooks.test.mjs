// R61.10 WebUI 轻量契约守卫：关键 DOM/CSS/JS 钩子存在（行为级验收由 .artifacts QA CDP 套件覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'public/subscriptions.js'), 'utf8');

test('订阅页站点筛选与手机切换钩子存在', () => {
  assert.match(html, /id="view-subscriptions"[^>]*class="[^"]*sub-panel-list/);
  assert.match(html, /id="sub-site-filter"/);
  assert.match(html, /id="sub-filter-empty"/);
  assert.match(html, /id="btn-sub-back-to-list"/);
  assert.match(css, /\.sub-filter-row\b/);
  assert.match(css, /\.sub-panel-works\b/);
  assert.match(css, /\.sub-back-to-list\b/);
});

test('站点筛选按 source+service 动态计算且手机单面板状态可切换', () => {
  assert.match(js, /siteFilter/);
  assert.match(js, /subSiteKey/);
  assert.match(js, /subVisibleItems/);
  assert.match(js, /syncSubSiteFilter/);
  assert.match(js, /setSubMobilePanel/);
  assert.match(js, /sub-panel-works/);
  assert.match(js, /applySubSiteFilter/);
  assert.match(js, /subSourceBadgeText/);
  assert.match(js, /source\s*===\s*['"]kemono['"]/);
});
