import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('x-v4：动词页不再使用复选框或原生 select，使用 chip + 托盘 + 自定义下拉', () => {
  const verbs = read('public/js/views/verbs.js');
  assert.doesNotMatch(verbs, /type:\s*'checkbox'/);
  assert.doesNotMatch(verbs, /el\('select'/);
  assert.match(verbs, /createDropdown/);
  assert.match(verbs, /aria-checked/);
  assert.match(verbs, /selected-tray/);
  assert.match(verbs, /tray-label/);
});

test('x-v4：管理员权重页有逐项数字框、滑块和行内校验，无原生 select', () => {
  const weights = read('public/admin/weights.js');
  assert.match(weights, /type:\s*'range'/);
  assert.match(weights, /step:\s*1/);
  assert.match(weights, /parseWeight/);
  assert.match(weights, /当前总和/);
  assert.match(weights, /invalid_weight/);
  assert.match(weights, /均衡分配/);
  assert.doesNotMatch(weights, /h\('select'/);
});

test('x-v4：主站与管理员页无整页刷新调用，活动/变位提交使用局部反馈', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js')) files.push(file);
    }
  };
  walk('public/js');
  walk('public/admin');
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /location\.reload\s*\(/, `${file} 不得整页刷新`);
  }
  assert.match(read('public/js/views/activities.js'), /feedbackHost/);
  assert.match(read('public/js/views/verbs.js'), /feedbackHost/);
});


test('x-v4：所有前端 JS 不再创建浏览器原生 select', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js')) files.push(file);
    }
  };
  walk('public/js');
  walk('public/admin');
  for (const file of files) {
    assert.doesNotMatch(read(file), /(?:el|h)\('select'/, `${file} 不得创建原生 select`);
  }
});

test('x-v7：导入启用流程不遮蔽全局 state，启用后可清理 stats', () => {
  const admin = read('public/admin/admin.js');
  assert.doesNotMatch(admin, /const state\s*=\s*batch\.enrichment_state/);
  assert.match(admin, /const enrichmentState\s*=\s*batch\.enrichment_state/);
  assert.match(admin, /state\.stats\s*=\s*null/);
});

test('x-v7：词库页不显示“题目待重建”文字', () => {
  const admin = read('public/admin/admin.js');
  assert.doesNotMatch(admin, /题目待重建/);
});
