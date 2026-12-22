const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ops = require('../out/operations');
const { parseStashes } = require('../out/model');

async function withRepo(body) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-ops-test-')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const list = () => parseStashes(git('stash', 'list', '-z', '--format=format:%H%x00%gd%x00%cr%x00%gs'));
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const get = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const has = name => fs.existsSync(path.join(dir, name));
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid'); git('config', 'core.autocrlf', 'false');
    put('a.txt', 'a\n'); put('b.txt', 'b\n'); put('old.txt', 'uno\ndos\ntres\ncuatro\n');
    git('add', '.'); git('commit', '-qm', 'base');
    await body({ dir, git, list, put, get, has });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('lista los archivos con su estado y lee su contenido', () => withRepo(async ({ dir, git, list, put }) => {
  put('a.txt', 'a2\n'); fs.unlinkSync(path.join(dir, 'b.txt')); git('mv', 'old.txt', 'new.txt'); put('sub/ñ [x].txt', 'nuevo\n');
  assert.equal(await ops.create(dir, 'varios', 'all'), true);
  assert.equal(git('status', '--porcelain'), '');
  const stash = list()[0];
  const files = await ops.listFiles(dir, stash.hash);
  assert.deepEqual(files.map(f => [f.status, f.path, f.oldPath]).sort(), [['D', 'b.txt', undefined], ['M', 'a.txt', undefined], ['R', 'new.txt', 'old.txt'], ['U', 'sub/ñ [x].txt', undefined]]);
  assert.equal((await ops.contentAt(dir, `${stash.hash}^1`, 'a.txt')).toString(), 'a\n');
  assert.equal((await ops.contentAt(dir, `${stash.hash}^3`, 'sub/ñ [x].txt')).toString(), 'nuevo\n');
}));

test('aplicar conserva el stash y pop lo quita, manteniendo lo preparado', () => withRepo(async ({ dir, git, list, put, get }) => {
  put('a.txt', 'preparado\n'); git('add', 'a.txt'); put('b.txt', 'sin preparar\n');
  await ops.create(dir, 'uno', 'all');
  assert.equal(await ops.apply(dir, list()[0]), 'ok');
  assert.equal(list().length, 1); assert.equal(git('diff', '--cached', '--name-only').trim(), 'a.txt');
  git('reset', '-q', '--hard');
  assert.equal(await ops.pop(dir, list()[0]), 'ok');
  assert.equal(list().length, 0); assert.equal(get('b.txt'), 'sin preparar\n');
}));

test('un conflicto conserva el stash y un archivo con cambios da error', () => withRepo(async ({ dir, git, list, put, get }) => {
  put('a.txt', 'stash\n'); await ops.create(dir, 'x', 'all');
  put('a.txt', 'sucio\n');
  await assert.rejects(ops.pop(dir, list()[0]));
  assert.equal(get('a.txt'), 'sucio\n'); assert.equal(list().length, 1);
  put('a.txt', 'otro\n'); git('commit', '-qam', 'otro');
  assert.equal(await ops.pop(dir, list()[0]), 'conflict');
  assert.equal(list().length, 1);
}));

test('borra el stash correcto aunque haya cambiado su posición y permite recuperarlo', () => withRepo(async ({ dir, list, put }) => {
  put('a.txt', '1\n'); await ops.create(dir, 'primero', 'all');
  const first = list()[0];
  put('a.txt', '2\n'); await ops.create(dir, 'segundo', 'all');
  await ops.drop(dir, first);
  assert.deepEqual(list().map(s => s.subject), ['On main: segundo']);
  await assert.rejects(ops.drop(dir, first), /no longer exists/);
  await ops.store(dir, first.hash, first.subject);
  assert.equal(list()[0].hash, first.hash); assert.equal(list()[0].subject, first.subject);
}));

test('renombrar mantiene el hash, tanto en el primero como en los demás', () => withRepo(async ({ dir, list, put }) => {
  put('a.txt', '1\n'); await ops.create(dir, 'primero', 'all');
  put('a.txt', '2\n'); await ops.create(dir, 'segundo', 'all');
  const [second, first] = list();
  await ops.rename(dir, second, 'dos: nuevo'); await ops.rename(dir, first, 'uno');
  assert.deepEqual(list().map(s => [s.hash, s.subject]), [[first.hash, 'On main: uno'], [second.hash, 'On main: dos: nuevo']]);
}));

test('crea stashes parciales y detecta que no hay cambios', () => withRepo(async ({ dir, git, list, put, get, has }) => {
  assert.equal(await ops.create(dir, 'nada', 'all'), false);
  put('n.txt', 'n\n'); assert.equal(await ops.create(dir, '', 'tracked'), false); assert.ok(has('n.txt'));
  put('a.txt', 'a2\n'); put('b.txt', 'b2\n'); git('mv', 'old.txt', 'new.txt');
  assert.equal(await ops.create(dir, 'parcial', 'all', ['a.txt', 'n.txt', 'new.txt']), true);
  assert.deepEqual((await ops.listFiles(dir, list()[0].hash)).map(f => f.path).sort(), ['a.txt', 'n.txt', 'new.txt']);
  assert.equal(get('b.txt'), 'b2\n'); assert.equal(get('a.txt'), 'a\n'); assert.ok(has('old.txt')); assert.ok(!has('n.txt'));
  put('a.txt', 'idx\n'); git('add', 'a.txt');
  assert.equal(await ops.create(dir, 'idx', 'staged'), true);
  assert.equal(get('b.txt'), 'b2\n'); assert.equal(get('a.txt'), 'a\n');
  git('add', 'b.txt'); assert.equal(await ops.create(dir, 'keep', 'keepIndex'), true); assert.equal(get('b.txt'), 'b2\n');
}));

test('guarda por separado un archivo cuyo borrado ya estaba preparado', () => withRepo(async ({ dir, git, list, get, has }) => {
  git('rm', '-q', 'a.txt', 'b.txt');
  assert.equal(await ops.create(dir, 'borrado', 'all', ['a.txt']), true);
  assert.equal(get('a.txt'), 'a\n'); assert.ok(!has('b.txt')); assert.equal(list().length, 1);
}));

test('guarda solo lo preparado de los archivos elegidos', () => withRepo(async ({ dir, git, list, put, get, has }) => {
  put('a.txt', 'a2\n'); put('n ñ.txt', 'n\n'); git('mv', 'old.txt', 'new.txt'); git('add', '.'); git('rm', '-q', 'b.txt');
  assert.equal(await ops.create(dir, 'uno', 'staged', ['n ñ.txt', 'new.txt']), true);
  assert.deepEqual((await ops.listFiles(dir, list()[0].hash)).map(f => f.status + f.path).sort(), ['An ñ.txt', 'Rnew.txt']);
  assert.equal(list()[0].subject, 'On main: uno');
  assert.deepEqual(git('status', '--porcelain').trim().split('\n').sort(), ['D  b.txt', 'M  a.txt']);
  assert.ok(has('old.txt')); assert.ok(!has('n ñ.txt'));
  assert.equal(await ops.create(dir, '', 'staged'), true);
  assert.equal(git('status', '--porcelain'), ''); assert.match(list()[0].subject, /^WIP on main: /); assert.equal(get('b.txt'), 'b\n');
  assert.equal(await ops.pop(dir, list()[0]), 'ok');
  assert.deepEqual(git('status', '--porcelain').trim().split('\n').sort(), ['D  b.txt', 'M  a.txt']);
  assert.equal(await ops.create(dir, 'x', 'staged', ['new.txt']), false);
}));

test('lo preparado se separa de lo no preparado, o no se toca nada si se mezclan', () => withRepo(async ({ dir, git, list, put, get }) => {
  const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
  put('largo.txt', lines.join('\n') + '\n'); git('add', '.'); git('commit', '-qm', 'largo');
  const first = ['PREPARADO', ...lines.slice(1)], both = [...first.slice(0, 29), 'SIN PREPARAR'];
  put('largo.txt', first.join('\n') + '\n'); git('add', '.'); put('largo.txt', both.join('\n') + '\n');
  assert.equal(await ops.create(dir, 'x', 'staged'), true);
  assert.equal(get('largo.txt'), ['l0', ...both.slice(1)].join('\n') + '\n');
  assert.equal((await ops.contentAt(dir, list()[0].hash, 'largo.txt')).toString(), first.join('\n') + '\n');
  assert.equal(git('status', '--porcelain'), ' M largo.txt\n');
  put('a.txt', 'a2\n'); git('add', 'a.txt'); put('a.txt', 'a3\n');
  await assert.rejects(ops.create(dir, 'y', 'staged', ['a.txt']), /Nothing was modified/);
  assert.equal(list().length, 1); assert.equal(get('a.txt'), 'a3\n'); assert.match(git('status', '--porcelain'), /^MM a\.txt/m);
}));

test('guarda archivos binarios preparados y localiza varios archivos', () => withRepo(async ({ dir, list, git, has }) => {
  const data = Buffer.from([0, 1, 2, 255, 0, 10, 13]);
  fs.writeFileSync(path.join(dir, 'bin.dat'), data); git('add', '.');
  assert.equal(await ops.create(dir, 'bin', 'staged'), true); assert.ok(!has('bin.dat'));
  assert.equal(await ops.pop(dir, list()[0]), 'ok'); assert.deepEqual(fs.readFileSync(path.join(dir, 'bin.dat')), data);
  assert.deepEqual((await ops.locateAll([path.join(dir, 'a.txt'), path.join(dir, 'b.txt'), path.join(dir, 'sub', 'c.txt')])).map(f => f.path), ['a.txt', 'b.txt', 'sub/c.txt']);
}));

test('trae un solo archivo sin tocar los demás', () => withRepo(async ({ dir, list, put, get, has }) => {
  put('a.txt', 'a2\n'); put('b.txt', 'b2\n'); put('n.txt', 'n\n'); await ops.create(dir, 'x', 'all');
  const { hash } = list()[0]; const files = await ops.listFiles(dir, hash);
  await ops.restoreFile(dir, hash, files.find(f => f.path === 'a.txt'));
  assert.equal(get('a.txt'), 'a2\n'); assert.equal(get('b.txt'), 'b\n'); assert.ok(!has('n.txt'));
  await ops.restoreFile(dir, hash, files.find(f => f.path === 'n.txt')); assert.equal(get('n.txt'), 'n\n');
}));

test('localiza el repositorio de un archivo borrado', () => withRepo(async ({ dir }) => {
  assert.deepEqual(await ops.locate(path.join(dir, 'no', 'existe.txt')), { repo: path.resolve(dir), path: 'no/existe.txt' });
}));
