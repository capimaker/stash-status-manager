const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseStashes, stateKey } = require('../out/model');
const hash = 'a'.repeat(40);
test('analiza entradas con Unicode y separadores en el mensaje', () => {
  const raw = [hash, 'stash@{1}', 'hace 2 días', 'trabajo | ñ', 'b'.repeat(40), 'stash@{0}', 'ahora', 'otro'].join('\0');
  const values = parseStashes(raw);
  assert.equal(values.length, 2);
  assert.equal(values[0].subject, 'trabajo | ñ');
});
test('admite lista vacía y rechaza salida truncada', () => {
  assert.deepEqual(parseStashes(''), []);
  assert.throws(() => parseStashes(hash + '\0stash@{0}'));
});
test('la clave no depende del índice y distingue repositorios', () => {
  assert.equal(stateKey('repo', hash), stateKey('repo', hash));
  assert.notEqual(stateKey('repo', hash), stateKey('otro', hash));
});
