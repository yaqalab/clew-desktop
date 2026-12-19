'use strict';
// A project's folder (`src/project-folder.js`): a person's own Word files. What matters is that
// none is ever lost: nothing outside the folder, nothing written over an edit or an open file,
// and the file as it was kept beside it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectFolder, tooWide, ownerFile, sha256, BACKUPS, KEPT, MAX_ATTACHMENT } = require('../src/project-folder');

const zip = (text) => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(text)]);
const bytesOf = (text) => new Uint8Array(zip(text));

// Removed at the end: one of them holds a file of 256 MB.
const made = [];
test.after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

function fresh(opts) {
  made.push(fs.mkdtempSync(path.join(os.tmpdir(), 'project-')));
  const dir = path.join(made.at(-1), 'Interviews');
  fs.mkdirSync(path.join(dir, 'second round'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Ana.docx'), zip('ana 1'));
  fs.writeFileSync(path.join(dir, 'second round', 'Ben été 田中.docx'), zip('ben 1'));
  return { dir, folder: createProjectFolder(dir, opts) };
}
const put = (dir, name, text = 'x') => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), zip(text));
};
const backups = (dir) => (fs.existsSync(path.join(dir, BACKUPS)) ? fs.readdirSync(path.join(dir, BACKUPS)).sort() : []);

test('lists the Word files, not Word’s own, hidden, other kinds or the backups; says which are open', async () => {
  const { dir, folder } = fresh();
  for (const n of ['~$Ana.docx', '.hidden.docx', 'macro.docm', 'notes.txt', `${BACKUPS}/Ana (2026-12-19 07.00.00).docx`]) put(dir, n);
  const all = (await folder.list()).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(all.map((f) => [f.path, f.open]), [['Ana.docx', true], ['second round/Ben été 田中.docx', false]]);
  await assert.rejects(createProjectFolder(path.join(dir, 'nowhere')).list(), { code: 'folder-gone' });
});

test('Word’s own mark: the name with its first letters given up as it grows', () => {
  assert.equal(ownerFile('Ana.docx'), '~$Ana.docx');
  assert.equal(ownerFile('abcdefg.docx'), '~$bcdefg.docx');
  assert.equal(ownerFile('Interview 01.docx'), '~$terview 01.docx');
});

test('nothing outside the folder, and nothing but a Word file, is reached', async () => {
  const { dir, folder } = fresh();
  put(path.dirname(dir), 'Outside.docx');
  put(dir, `${BACKUPS}/Ana (2026-12-19 07.00.00).docx`);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  for (const p of ['../Outside.docx', 'second round/../../Outside.docx', 'C:/Windows/x.docx', '/x.docx', '..\\Outside.docx']) {
    await assert.rejects(folder.read(p), undefined, p);
    await assert.rejects(folder.save(p, bytesOf('evil'), 'x'), undefined, p);
  }
  for (const p of ['notes.txt', '~$Ana.docx', `${BACKUPS}/Ana (2026-12-19 07.00.00).docx`, `clew backups/Ana (2026-12-19 07.00.00).docx`]) {
    if (process.platform !== 'win32' && p.startsWith('clew')) continue;
    await assert.rejects(folder.read(p), { code: 'not-word' }, p);
  }
});

test('a save keeps the file as it was beside it, then replaces it', async () => {
  const { dir, folder } = fresh({ now: () => new Date(2026, 11, 19, 7, 5, 9) });
  const rel = 'second round/Ben été 田中.docx';
  const was = await folder.read(rel);
  const saved = await folder.save(rel, bytesOf('ben 2'), was.hash);
  assert.equal(saved.hash, sha256(bytesOf('ben 2')));
  assert.equal(saved.backup, `${BACKUPS}/second round - Ben été 田中 (2026-12-19 07.05.09).docx`);
  assert.deepEqual(fs.readFileSync(path.join(dir, rel)), zip('ben 2'));
  assert.deepEqual(fs.readFileSync(path.join(dir, ...saved.backup.split('/'))), zip('ben 1'));
  // Twice in one second: neither copy takes the other's place.
  await folder.save(rel, bytesOf('ben 3'), saved.hash);
  assert.equal(backups(dir).length, 2);
});

test('never over an edit made meanwhile, a file gone, or with what is not a Word file', async () => {
  const { dir, folder } = fresh();
  const was = await folder.read('Ana.docx');
  fs.writeFileSync(path.join(dir, 'Ana.docx'), zip('ana edited in Word'));
  await assert.rejects(folder.save('Ana.docx', bytesOf('ana from Clew'), was.hash), { code: 'changed' });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'Ana.docx')), zip('ana edited in Word'));
  const now = await folder.read('Ana.docx');
  await assert.rejects(folder.save('Ana.docx', new Uint8Array([1, 2, 3]), now.hash), { code: 'not-word' });
  await assert.rejects(folder.save('Ana.docx', 'PK text', now.hash), { code: 'not-word' });
  await assert.rejects(folder.save('New.docx', bytesOf('x'), now.hash), { code: 'gone' });
  assert.equal(fs.existsSync(path.join(dir, 'New.docx')), false);
  assert.deepEqual(backups(dir), []);
});

test('a read-only file is left alone', async () => {
  const { dir, folder } = fresh();
  const was = await folder.read('Ana.docx');
  fs.chmodSync(path.join(dir, 'Ana.docx'), 0o444);
  await assert.rejects(folder.save('Ana.docx', bytesOf('x'), was.hash), { code: 'read-only' });
  fs.chmodSync(path.join(dir, 'Ana.docx'), 0o666);
});

test('not while Word has it open (its mark, where files are not locked)', async () => {
  const { dir, folder } = fresh({ platform: 'darwin' });
  const was = await folder.read('Ana.docx');
  put(dir, '~$Ana.docx');
  await assert.rejects(folder.save('Ana.docx', bytesOf('x'), was.hash), { code: 'in-use' });
  fs.rmSync(path.join(dir, '~$Ana.docx'));
  await folder.save('Ana.docx', bytesOf('ana 2'), was.hash);
});

test('not while another program holds it, as Word does on Windows', { skip: process.platform !== 'win32' }, async () => {
  const { dir, folder } = fresh();
  const was = await folder.read('Ana.docx');
  const file = path.join(dir, 'Ana.docx').replace(/'/g, "''");
  const holder = spawn('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$f=[IO.File]::Open('${file}','Open','ReadWrite','Read'); 'held'; [void][Console]::In.ReadLine(); $f.Close()`,
  ]);
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  try {
    await assert.rejects(folder.save('Ana.docx', bytesOf('x'), was.hash), { code: 'in-use' });
    // It can still be read, for what it holds.
    assert.equal((await folder.read('Ana.docx')).hash, was.hash);
  } finally {
    holder.stdin.end('\n');
    await new Promise((resolve) => holder.once('exit', resolve));
  }
  assert.deepEqual(backups(dir), []);
  await folder.save('Ana.docx', bytesOf('ana 2'), was.hash);
});

test('the ten newest copies of each file are kept, another file’s and the person’s own left', async () => {
  let minute = 0;
  const { dir, folder } = fresh({ now: () => new Date(2026, 11, 19, 8, minute++, 0) });
  put(dir, `${BACKUPS}/Ana (my own copy).docx`);
  put(dir, `${BACKUPS}/Ana B (2020-01-01 00.00.00).docx`);
  let { hash } = await folder.read('Ana.docx');
  for (let i = 0; i < KEPT + 3; i++) ({ hash } = await folder.save('Ana.docx', bytesOf(`ana ${i}`), hash));
  const names = backups(dir);
  assert.equal(names.filter((n) => /^Ana \(2026/.test(n)).length, KEPT);
  assert.ok(names.includes('Ana (my own copy).docx') && names.includes('Ana B (2020-01-01 00.00.00).docx'));
  assert.ok(!names.includes('Ana (2026-12-19 08.00.00).docx'));
});

test('a folder that is a whole disk, the home folder or Clew’s own is refused', () => {
  const home = path.join(os.tmpdir(), 'people', 'ana');
  const clew = path.join(home, 'Documents', 'Clew');
  const opts = { home, forbidden: [clew] };
  assert.match(tooWide(path.parse(home).root, opts), /whole disk/);
  assert.match(tooWide(home, opts), /everything/);
  assert.match(tooWide(path.dirname(home), opts), /everything/);
  assert.match(tooWide(path.join(clew, 'Fieldwork'), opts), /Clew’s own/);
  assert.equal(tooWide(path.join(home, 'Documents', 'Interviews'), opts), null);
});

test('the files Clew can import: listed and read, a PDF too; no other kind, nothing outside', async () => {
  const { dir, folder } = fresh();
  for (const n of ['T10.pdf', 'New/T11.PDF', 'notes.txt', 'data.xlsx', 'all.zip', '.hidden.pdf', '~$x.pdf', `${BACKUPS}/old.docx`]) put(dir, n);
  put(path.dirname(dir), 'Outside.pdf');
  const all = (await folder.importable()).map((f) => f.path).sort();
  assert.deepEqual(all, ['Ana.docx', 'New/T11.PDF', 'T10.pdf', 'notes.txt', 'second round/Ben été 田中.docx']);
  assert.deepEqual(Buffer.from(await folder.readImportable('New/T11.PDF')), zip('x'));
  for (const p of ['data.xlsx', 'all.zip', '.hidden.pdf', `${BACKUPS}/old.docx`]) {
    await assert.rejects(folder.readImportable(p), { code: 'not-importable' }, p);
  }
  await assert.rejects(folder.readImportable('nowhere.pdf'), { code: 'gone' });
  for (const p of ['../Outside.pdf', 'New/../../Outside.pdf', 'C:/Windows/x.pdf', '/x.pdf', '..\\Outside.pdf']) {
    await assert.rejects(folder.readImportable(p), undefined, p);
  }
  // A PDF is read, never written.
  await assert.rejects(folder.save('T10.pdf', bytesOf('evil'), 'x'), { code: 'not-word' });
});

test('the files that can be attached: an image, a recording, a table; no page, program or archive', async () => {
  const { dir, folder } = fresh();
  for (const n of ['matrix T10.png', 'New/field.JPG', 'talk.m4a', 'data.xlsx', 'page.html', 'draw.svg', 'all.zip', 'run.exe', '.hidden.png', `${BACKUPS}/old.docx`]) put(dir, n);
  put(path.dirname(dir), 'Outside.png');
  // Larger than what can be read: its length alone, so the test writes nothing that big.
  fs.closeSync(fs.openSync(path.join(dir, 'huge.mp4'), 'w'));
  fs.truncateSync(path.join(dir, 'huge.mp4'), MAX_ATTACHMENT + 1);
  fs.writeFileSync(path.join(dir, 'long.wav'), Buffer.alloc(20_000_000));
  const listed = await folder.attachable();
  const all = listed.map((f) => f.path).sort();
  assert.deepEqual(listed.filter((f) => f.tooLarge).map((f) => f.path), ['huge.mp4']);
  assert.equal((await folder.readAttachable('long.wav')).length, 20_000_000);
  assert.deepEqual(all, ['Ana.docx', 'New/field.JPG', 'data.xlsx', 'huge.mp4', 'long.wav', 'matrix T10.png', 'second round/Ben été 田中.docx', 'talk.m4a']);
  assert.deepEqual(Buffer.from(await folder.readAttachable('matrix T10.png')), zip('x'));
  for (const p of ['page.html', 'draw.svg', 'all.zip', 'run.exe', '.hidden.png', `${BACKUPS}/old.docx`]) {
    await assert.rejects(folder.readAttachable(p), { code: 'not-attachable' }, p);
  }
  await assert.rejects(folder.readAttachable('huge.mp4'), { code: 'too-large' });
  await assert.rejects(folder.readAttachable('nowhere.png'), { code: 'gone' });
  for (const p of ['../Outside.png', 'New/../../Outside.png', '/x.png', '..\\Outside.png']) {
    await assert.rejects(folder.readAttachable(p), undefined, p);
  }
});
