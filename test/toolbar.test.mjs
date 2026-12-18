import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const resource = file => readFileSync(new URL('../app/'+file, import.meta.url), 'utf8');
test('预览图标逐一提供中文悬停提示与无障碍名称', () => {
  const html = resource('index.html');
  const dialog = html.split('<dialog id="previewDialog"')[1].split('</dialog>')[0];
  const buttons = [...dialog.matchAll(/<button (.*?)>(.*?)<\/button>/gs)];
  assert.equal(buttons.length,21);
  const names = new Map();
  for (const [,attrs,body] of buttons) {
    const name = attrs.match(/aria-label="([^"]+)"/)?.[1];
    const tip = attrs.match(/data-tip="([^"]+)"/)?.[1];
    assert.match(name, /[\u4e00-\u9fff]/);
    assert.ok(tip.startsWith(name));
    assert.match(body,/^<svg .*aria-hidden="true".*<path .*<\/svg>$/);
    names.set(attrs.match(/id="([^"]+)"/)[1], name);
  }
  assert.equal(names.get('snip'),'裁剪');
  assert.equal(names.get('applyCrop'),'应用裁剪');
  assert.equal(names.get('editMode'),'编辑');
  assert.doesNotMatch(dialog+resource('viewer.js'),/截图/);
  assert.ok(html.includes('href="./toolbar.css"'));
  const css = resource('toolbar.css');
  assert.match(css,/:focus-visible::after/);
  assert.match(css,/@media \(hover:hover\) and \(pointer:fine\)/);
  assert.match(css,/prefers-reduced-motion:no-preference/);
});
