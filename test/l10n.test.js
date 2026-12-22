const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const holes = text => (text.match(/\{\d+\}/g) || []).sort();

test('every message has a Spanish translation with the same placeholders', () => {
  const bundle = json('l10n/bundle.l10n.es.json');
  const used = new Set();
  for (const name of fs.readdirSync(path.join(root, 'src'))) {
    const source = fs.readFileSync(path.join(root, 'src', name), 'utf8');
    for (const found of source.matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)) used.add(found[1].replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'));
  }
  assert.deepEqual([...used].sort(), Object.keys(bundle).sort());
  for (const [english, spanish] of Object.entries(bundle)) assert.deepEqual(holes(spanish), holes(english), english);
});

test('the manifest keys exist in both languages', () => {
  const used = [...new Set([...fs.readFileSync(path.join(root, 'package.json'), 'utf8').matchAll(/"%([\w.]+)%"/g)].map(found => found[1]))].sort();
  assert.deepEqual(Object.keys(json('package.nls.json')).sort(), used);
  assert.deepEqual(Object.keys(json('package.nls.es.json')).sort(), used);
});
