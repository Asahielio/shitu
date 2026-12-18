import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/themes.js', import.meta.url), 'utf8');

class Node {
  constructor(id = '') {
    this.id = id;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.dataset = {};
    this.open = false;
    this.value = '';
    this.textContent = '';
  }
  append(...children) { this.children.push(...children); }
  addEventListener(type, callback) {
    const entries = this.listeners.get(type) ?? [];
    entries.push(callback);
    this.listeners.set(type, entries);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  setCustomValidity(value) { this.validationMessage = value; }
  click() { this.onclick?.(); }
}

function createTheme(store = new Map()) {
  const properties = new Map();
  const root = new Node('root');
  root.style = {
    setProperty(name, value) { properties.set(name, value); },
    getPropertyValue(name) { return properties.get(name) ?? ''; },
    removeProperty(name) { properties.delete(name); },
  };
  const ids = Object.fromEntries([
    'themeDialog', 'theme', 'customTheme', 'themeError', 'themePresets', 'themeReset', 'themeCancel', 'themeSave',
  ].map(id => [id, new Node(id)]));
  ids.themeDialog.showModal = () => { ids.themeDialog.open = true; };
  ids.themeDialog.close = () => {
    ids.themeDialog.open = false;
    for (const callback of ids.themeDialog.listeners.get('close') ?? []) callback();
  };

  const fields = [];
  for (let index = 1; index <= 3; index++) {
    const text = new Node('themeHex' + index);
    const picker = new Node('themePicker' + index);
    picker.value = '#000000';
    const field = new Node('themeField' + index);
    field.querySelector = selector => selector === 'input[type=text]' ? text : picker;
    fields.push({ field, text, picker });
  }
  ids.customTheme.querySelectorAll = selector => selector === '.themeField' ? fields.map(item => item.field) : [];
  ids.customTheme.listeners = new Map();
  ids.themePresets.children = [];

  const document = {
    documentElement: root,
    createElement() { return new Node(); },
    getElementById(id) { return ids[id]; },
  };
  const localStorage = {
    getItem(key) { return store.get(key) ?? null; },
    setItem(key, value) { store.set(key, String(value)); },
  };
  vm.runInNewContext(source, { document, localStorage, console });
  return { ids, fields, properties, store };
}

function luminance(hex) {
  const rgb = hex.slice(1).match(/../g).map(value => Number.parseInt(value, 16) / 255);
  return rgb.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left);
  return (light + .05) / (dark + .05);
}

test('all nine palettes match the supplied colors and maintain readable text', () => {
  const expected = [
    ['#F476A0', '#50505E', '#262626'], ['#EA758B', '#33738C', '#303030'],
    ['#F25599', '#72525B', '#232021'], ['#FF7F91', '#263F29', '#171E18'],
    ['#FF668E', '#FFC7D2', '#2B2227'], ['#F9A0C2', '#353951', '#161926'],
    ['#FF94B5', '#4D603C', '#212121'], ['#FD6391', '#303241', '#1E1518'],
    ['#FF9FC8', '#067087', '#494245'],
  ];
  const app = createTheme();
  app.ids.theme.click();
  assert.equal(app.ids.themePresets.children.length, 9);

  for (const [index, colors] of expected.entries()) {
    const card = app.ids.themePresets.children[index];
    assert.equal(card.children[1].children.map(swatch => swatch.style.backgroundColor).join(','), colors.join(','));
    card.click();
    assert.equal(app.properties.get('--accent'), colors[0]);
    assert.equal(app.properties.get('--bg'), colors[2]);
    for (const surface of ['--bg', '--panel', '--control', '--hover', '--selected']) {
      assert.ok(contrast(app.properties.get('--text'), app.properties.get(surface)) >= 4.5, `Palette ${index + 1}: ${surface}`);
    }
    assert.ok(contrast(app.properties.get('--accent-ink'), colors[0]) >= 4.5, `Palette ${index + 1}: accent button`);
    assert.ok(contrast(app.properties.get('--selected-ink'), app.properties.get('--selected')) >= 4.5, `Palette ${index + 1}: selected navigation`);
    assert.ok(contrast(app.properties.get('--preview-ink'), app.properties.get('--preview')) >= 4.5, `Palette ${index + 1}: preview`);
  }

  app.ids.themeCancel.click();
  assert.equal(app.ids.themeDialog.open, false);
  assert.equal(app.properties.get('--accent'), undefined);
  assert.equal(app.store.get('shitu.appearance.v1'), undefined);
});

test('custom colors validate, save across reload, cancel drafts, and reset to defaults', () => {
  const app = createTheme();
  app.ids.theme.click();
  const first = app.fields[0].text;
  first.value = 'bad';
  first.listeners.get('input')[0]();
  assert.equal(first.getAttribute('aria-invalid'), 'true');
  assert.match(first.validationMessage, /六位十六进制/);
  assert.match(app.ids.themeError.textContent, /六位十六进制/);

  const colors = ['#123456', '#F1C40F', '#101010'];
  for (const [index, color] of colors.entries()) {
    app.fields[index].text.value = color;
    app.fields[index].text.listeners.get('input')[0]();
  }
  let prevented = false;
  app.ids.customTheme.listeners.get('submit')[0]({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(app.ids.themeDialog.open, false);
  assert.deepEqual(JSON.parse(app.store.get('shitu.appearance.v1')), { kind: 'custom', colors });
  assert.equal(app.properties.get('--accent'), colors[0]);

  const reloaded = createTheme(app.store);
  assert.equal(reloaded.properties.get('--accent'), colors[0]);
  reloaded.ids.theme.click();
  assert.deepEqual(reloaded.fields.map(item => item.text.value), colors);
  reloaded.ids.themePresets.children[0].click();
  reloaded.ids.themeCancel.click();
  assert.equal(reloaded.properties.get('--accent'), colors[0], 'cancel discards the unsaved preset');

  reloaded.ids.theme.click();
  reloaded.ids.themeReset.click();
  assert.equal(reloaded.properties.get('--accent'), undefined);
  reloaded.ids.customTheme.listeners.get('submit')[0]({ preventDefault() {} });
  assert.deepEqual(JSON.parse(reloaded.store.get('shitu.appearance.v1')), {
    kind: 'default', colors: ['#BEF29A', '#333842', '#17191D'],
  });
  const defaultReload = createTheme(reloaded.store);
  assert.equal(defaultReload.properties.get('--accent'), undefined);
});
