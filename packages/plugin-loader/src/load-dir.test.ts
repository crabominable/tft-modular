import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadPackFromDirectory } from "./load-dir.ts";
import { MAX_ASSET_BYTES } from "./limits.ts";

test("normalizes a missing directory into a LoadResult error", async () => {
  const missing = path.join(os.tmpdir(), `tft-missing-${Date.now()}-${Math.random()}`);
  const result = await loadPackFromDirectory(missing);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DirectoryNotFound/);
});

test("normalizes a file path into a NotADirectory LoadResult error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  const file = path.join(root, "pack.json");
  try {
    await writeFile(file, "{}");
    const result = await loadPackFromDirectory(file);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /NotADirectory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsupported directory assets with the same contract as ZIP assets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  try {
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "assets", "icon.gif"), "not allowed");
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /UnsupportedAssetType/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects oversized directory assets before pack validation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  try {
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "assets", "icon.png"), new Uint8Array(MAX_ASSET_BYTES + 1));
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /AssetTooLarge|MAX_ASSET_BYTES/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects case-folded duplicate directory paths", async (t) => {
  if (process.platform === "win32") {
    t.skip("case-folded duplicate names cannot coexist on Windows");
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  try {
    await writeFile(path.join(root, "Manifest.json"), "{}");
    await writeFile(path.join(root, "manifest.json"), "{}");
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /DuplicatePath/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a directory file changed during the bounded read", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  const initial = new Uint8Array(8 * 1024 * 1024);
  const changed = new Uint8Array(8 * 1024 * 1024);
  changed.fill(7);
  try {
    const notes = path.join(root, "notes");
    await mkdir(notes);
    const target = path.join(notes, "large.txt");
    await writeFile(target, initial);
    let mutationStarted = false;
    const mutation = setTimeout(() => {
      mutationStarted = true;
      void writeFile(target, changed);
    }, 1);
    const result = await loadPackFromDirectory(root);
    clearTimeout(mutation);
    if (!mutationStarted) {
      t.skip("filesystem read completed before the mutation window");
      return;
    }
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /FileChanged|TOCTOU|changed/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("normalizes invalid directory arguments into a LoadResult error", async () => {
  const result = await loadPackFromDirectory(null as unknown as string);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DirectoryReadFailed|InvalidDirectory/);
});

test("rejects a symlinked file instead of following it outside the pack", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "tft-outside-"));
  try {
    const secret = path.join(outside, "secret.bin");
    await writeFile(secret, "outside-content");
    await mkdir(path.join(root, "assets"));
    try {
      await symlink(secret, path.join(root, "assets", "evil.png"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "EACCES") {
        t.skip("symlink creation requires privileges on this machine");
        return;
      }
      throw err;
    }
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /UnsafeSymlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("refuses to traverse a symlinked directory pointing outside the pack", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "tft-outside-"));
  try {
    await writeFile(path.join(outside, "payload.json"), "{}");
    const type = process.platform === "win32" ? "junction" : "dir";
    try {
      await symlink(outside, path.join(root, "sub"), type);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "EACCES") {
        t.skip("symlink creation requires privileges on this machine");
        return;
      }
      throw err;
    }
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /UnsafeSymlink|PathEscapesRoot|DirectoryCycle/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("rejects a dangling symlink instead of crashing the walk", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tft-loader-"));
  try {
    try {
      await symlink(
        path.join(root, "does-not-exist.bin"),
        path.join(root, "ghost.json"),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "EACCES") {
        t.skip("symlink creation requires privileges on this machine");
        return;
      }
      throw err;
    }
    const result = await loadPackFromDirectory(root);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /UnsafeSymlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
