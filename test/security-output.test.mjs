import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { copyWithoutOverwrite, findGeneratedImage, generate, parseArgs } from '../skills/codex-imagegen/scripts/imagegen.mjs';
import { makeJpeg, makePng, makeWebp, runCli, STUB, tempDir } from './helpers.mjs';

function setup() {
  const home = tempDir('cxig-security-');
  const threadId = 'current-thread';
  const dir = path.join(home, 'generated_images', threadId);
  fs.mkdirSync(dir, { recursive: true });
  return { home, threadId, dir, startedAt: Date.now() };
}

function find({ home, threadId, startedAt }, lastMessage = '') {
  return findGeneratedImage({ codexHome: home, threadId, startedAt, lastMessage });
}

function writeFixture(dir, name, bytes, mtime = Date.now()) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  const when = new Date(mtime);
  fs.utimesSync(file, when, when);
  return file;
}

test('output discovery ignores fresh unrelated image paths in model messages', () => {
  const ctx = setup();
  const elsewhere = tempDir('cxig-unrelated-');
  const file = writeFixture(elsewhere, 'private.png', makePng(4, 3));
  assert.equal(find(ctx, `Saved to \`${file}\``), null);
});

test('output discovery ignores fresh non-image files named .png in model messages', () => {
  const ctx = setup();
  const elsewhere = tempDir('cxig-unrelated-');
  const file = writeFixture(elsewhere, 'private.png', Buffer.from('Synthetic private text'));
  assert.equal(find(ctx, file), null);
});

test('output discovery rejects stale images even in the current thread folder', () => {
  const ctx = setup();
  writeFixture(ctx.dir, 'old.png', makePng(4, 3), ctx.startedAt - 60000);
  assert.equal(find(ctx), null);
});

test('output discovery ignores valid fresh images from a different thread', () => {
  const ctx = setup();
  const other = path.join(ctx.home, 'generated_images', 'another-thread');
  fs.mkdirSync(other);
  const file = writeFixture(other, 'image.png', makePng(4, 3));
  assert.equal(find(ctx, file), null);
});

test('output discovery rejects missing and unsafe thread identifiers without message fallback', () => {
  const ctx = setup();
  const file = writeFixture(ctx.dir, 'image.png', makePng(4, 3));
  for (const threadId of [null, '', '.', '..', '../current-thread', 'current-thread/child', 'current-thread\\child']) {
    assert.equal(find({ ...ctx, threadId }, file), null, `thread id ${JSON.stringify(threadId)}`);
  }
});

test('output discovery rejects non-images and incomplete or zero-dimension image headers', async (t) => {
  const zeroWidthPng = makePng(4, 3);
  zeroWidthPng.writeUInt32BE(0, 16);
  const zeroHeightJpeg = makeJpeg(4, 0);
  const truncatedWebp = makeWebp('VP8X', 4, 3).subarray(0, 16);
  const cases = [
    ['non-image.png', Buffer.from('not an image')],
    ['truncated.png', makePng(4, 3).subarray(0, 16)],
    ['zero-width.png', zeroWidthPng],
    ['zero-height.jpg', zeroHeightJpeg],
    ['truncated.webp', truncatedWebp],
  ];
  for (const [name, bytes] of cases) {
    await t.test(name, () => {
      const ctx = setup();
      writeFixture(ctx.dir, name, bytes);
      assert.equal(find(ctx), null);
    });
  }
});

test('output discovery selects the newest valid image rather than a newer malformed file', () => {
  const ctx = setup();
  writeFixture(ctx.dir, 'older.png', makePng(2, 2), ctx.startedAt);
  const valid = writeFixture(ctx.dir, 'valid.jpg', makeJpeg(5, 3), ctx.startedAt + 1000);
  writeFixture(ctx.dir, 'newer.png', Buffer.from('invalid output'), ctx.startedAt + 2000);
  const result = find(ctx);
  assert.equal(result.file, valid);
});

test('output discovery validates and snapshots PNG, JPEG, and every supported WebP header', async (t) => {
  const cases = [
    ['image.png', makePng(4, 3), 'png'],
    ['image.jpg', makeJpeg(4, 3), 'jpeg'],
    ['image.webp', makeWebp('VP8X', 4, 3), 'webp'],
    ['image.webp', makeWebp('VP8L', 4, 3), 'webp'],
    ['image.webp', makeWebp('VP8 ', 4, 3), 'webp'],
  ];
  for (const [i, [name, bytes, type]] of cases.entries()) {
    await t.test(`${type} variant ${i}`, () => {
      const ctx = setup();
      const file = writeFixture(ctx.dir, name, bytes);
      const result = find(ctx);
      assert.equal(result.file, file);
      assert.deepEqual(result.data, bytes);
      assert.deepEqual(result.size, { type, width: 4, height: 3 });
    });
  }
});

test('output discovery rejects a linked generated_images directory', () => {
  const home = tempDir('cxig-link-home-');
  const target = tempDir('cxig-link-target-');
  const threadId = 'current-thread';
  fs.mkdirSync(path.join(target, threadId));
  writeFixture(path.join(target, threadId), 'image.png', makePng(4, 3));
  const link = path.join(home, 'generated_images');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'fixture is a link, not a regular directory');
  assert.equal(find({ home, threadId, startedAt: Date.now() }), null);
});

test('output discovery supports a user-linked CODEX_HOME while keeping child directories regular', () => {
  const ctx = setup();
  const file = writeFixture(ctx.dir, 'image.png', makePng(4, 3));
  const container = tempDir('cxig-linked-home-');
  const linkedHome = path.join(container, 'home');
  fs.symlinkSync(ctx.home, linkedHome, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(linkedHome).isSymbolicLink(), true);
  const image = find({ ...ctx, home: linkedHome });
  assert.equal(image.file, fs.realpathSync(file));
  assert.deepEqual(image.size, { type: 'png', width: 4, height: 3 });
});

test('output discovery supports Windows extended-length CODEX_HOME paths', { skip: process.platform !== 'win32' }, () => {
  const ctx = setup();
  const bytes = makePng(4, 3);
  const file = writeFixture(ctx.dir, 'image.png', bytes);
  const namespacedHome = path.toNamespacedPath(ctx.home);
  assert.notEqual(namespacedHome, ctx.home, 'fixture really uses a Windows namespaced path');
  assert.equal(fs.existsSync(path.toNamespacedPath(file)), true, 'the image is accessible by its extended-length path');
  const image = find({ ...ctx, home: namespacedHome });
  assert.ok(image, 'a fresh regular image must not be rejected because CODEX_HOME uses extended-length syntax');
  assert.deepEqual(image.data, bytes);
  assert.deepEqual(image.size, { type: 'png', width: 4, height: 3 });
});

test('output discovery rejects a linked thread directory', () => {
  const home = tempDir('cxig-link-home-');
  const target = tempDir('cxig-link-target-');
  const threadId = 'current-thread';
  fs.mkdirSync(path.join(home, 'generated_images'));
  writeFixture(target, 'image.png', makePng(4, 3));
  const link = path.join(home, 'generated_images', threadId);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'fixture is a link, not a regular directory');
  assert.equal(find({ home, threadId, startedAt: Date.now() }), null);
});

test('output discovery rejects symbolic links to image files', (t) => {
  const ctx = setup();
  const elsewhere = tempDir('cxig-unrelated-');
  const target = writeFixture(elsewhere, 'image.png', makePng(4, 3));
  const link = path.join(ctx.dir, 'linked.png');
  try {
    fs.symlinkSync(target, link, 'file');
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'ENOTSUP') {
      t.skip(`file symlinks unavailable: ${err.code}`);
      return;
    }
    throw err;
  }
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(find(ctx), null);
});

test('saving validated bytes survives source replacement and preserves an existing output', () => {
  const ctx = setup();
  const original = makePng(4, 3);
  const source = writeFixture(ctx.dir, 'image.png', original);
  const image = find(ctx);
  fs.unlinkSync(source);
  fs.writeFileSync(source, 'Replacement data must not be copied');
  const dest = path.join(tempDir('cxig-save-'), 'image.png');
  fs.writeFileSync(dest, 'Existing output must remain unchanged');
  const saved = copyWithoutOverwrite(image.data, dest);
  assert.equal(saved, path.join(path.dirname(dest), 'image-2.png'));
  assert.deepEqual(fs.readFileSync(saved), original);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'Existing output must remain unchanged');
});

test('generate saves its validated snapshot if the source is replaced before the destination is created', async () => {
  const ctx = setup();
  const out = path.join(ctx.home, 'output', 'image.png');
  const source = path.join(ctx.dir, 'ig_stub.png');
  const original = makePng(4, 3);
  const replacement = makePng(7, 6);
  const mkdirSync = fs.mkdirSync;
  let replaced = false;
  // The destination folder is created after discovery. Replace the source at
  // that boundary to expose a second read/copy of the original source path.
  fs.mkdirSync = function (dir, ...args) {
    if (path.resolve(String(dir)) === path.dirname(out) && fs.existsSync(source) && !replaced) {
      fs.writeFileSync(source, replacement);
      replaced = true;
    }
    return mkdirSync.call(this, dir, ...args);
  };
  let result;
  try {
    result = await generate(parseArgs(['--prompt', 'a test image', '--out', out]), {
      ...process.env,
      CODEX_BIN: STUB,
      CODEX_HOME: ctx.home,
      STUB_MODE: 'ok',
      STUB_SIZE: '4x3',
      STUB_FORMAT: 'png',
      STUB_THREAD: ctx.threadId,
    });
  } finally {
    fs.mkdirSync = mkdirSync;
  }
  assert.equal(replaced, true, 'the source was really replaced at the save boundary');
  assert.deepEqual(fs.readFileSync(source), replacement, 'source now holds different valid image bytes');
  assert.equal(result.ok, true);
  assert.equal(result.width, 4);
  assert.equal(result.height, 3);
  assert.deepEqual(fs.readFileSync(result.out), original, 'saved bytes match the validated image, not the replacement');
});

test('CLI rejects malformed or stale output with exit 4, writes nothing, and never retries', async (t) => {
  for (const mode of ['malformed', 'stale']) {
    await t.test(mode, () => {
      const out = path.join(tempDir('cxig-cli-security-'), 'output.png');
      const result = runCli(['--prompt', 'a test image', '--out', out], { env: { STUB_MODE: mode } });
      assert.equal(result.status, 4, result.stderr);
      assert.equal(result.json.ok, false);
      assert.equal(result.json.code, 4);
      assert.equal(fs.existsSync(out), false);
      assert.equal(result.record.length, 1, 'only one generation was requested');
      assert.equal(fs.existsSync(result.record[0].cwd), false, 'scratch folder was cleaned');
    });
  }
});
