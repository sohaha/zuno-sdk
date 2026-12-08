import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

const { zunoBinaryUsable, ensureZunoBinary, cachedBinaryVersion } = await import("../dist/runtime/binary-installer.js");

const WRAPPER = '#!/usr/bin/env sh\nexec "$self_dir/zuno.bin" "$@"\n';

function sandbox(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zuno-sdk-binary-usable-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("wrapper without sidecar is not usable", (t) => {
  const dir = sandbox(t);
  const wrapper = path.join(dir, "zuno");
  fs.writeFileSync(wrapper, WRAPPER, { mode: 0o755 });
  assert.equal(zunoBinaryUsable(wrapper), false);
});

test("wrapper with sidecar is usable", (t) => {
  const dir = sandbox(t);
  const wrapper = path.join(dir, "zuno");
  fs.writeFileSync(wrapper, WRAPPER, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "zuno.bin"), "fake-real-binary", { mode: 0o755 });
  assert.equal(zunoBinaryUsable(wrapper), true);
});

test("sidecar must be executable", (t) => {
  const dir = sandbox(t);
  const wrapper = path.join(dir, "zuno");
  fs.writeFileSync(wrapper, WRAPPER, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "zuno.bin"), "fake-real-binary", { mode: 0o644 });
  assert.equal(zunoBinaryUsable(wrapper), false);
});

test("large non-script binary is usable without sidecar", (t) => {
  const dir = sandbox(t);
  const bin = path.join(dir, "zuno");
  fs.writeFileSync(bin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  assert.equal(zunoBinaryUsable(bin), true);
});

test("missing or non-executable file is not usable", (t) => {
  const dir = sandbox(t);
  assert.equal(zunoBinaryUsable(path.join(dir, "missing")), false);
  const bin = path.join(dir, "zuno");
  fs.writeFileSync(bin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o644 });
  assert.equal(zunoBinaryUsable(bin), false);
});

function fakeZip(files: Record<string, string | Buffer>): Buffer {
  const entries = Object.entries(files).map(([name, content]) => ({
    name: Buffer.from(name),
    data: Buffer.isBuffer(content) ? content : Buffer.from(content),
  }));
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const compressed = zlib.deflateRawSync(entry.data);
    const local = Buffer.alloc(30 + entry.name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(entry.name.length, 26);
    entry.name.copy(local, 30);
    locals.push(local, compressed);
    const central = Buffer.alloc(46 + entry.name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt32LE(offset, 42);
    entry.name.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

async function serveRelease(version: string, bin: Buffer) {
  const zip = fakeZip({ zuno: bin });
  const server = http.createServer((req, res) => {
    if (req.url === "/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      const target = process.platform === "darwin"
        ? (process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin")
        : process.platform === "linux"
          ? (process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu")
          : (process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc");
      res.end(JSON.stringify({ version, assets: [{ target, name: "zuno.zip", url: `http://127.0.0.1:${(server.address() as any).port}/zuno.zip` }] }));
      return;
    }
    if (req.url === "/zuno.zip") { res.writeHead(200); res.end(zip); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function withEnv(vars: Record<string, string | undefined>) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return () => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}

test("binaryUpdate latest downloads newer cached binary", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const { base, close } = await serveRelease("1.2.3", Buffer.alloc(128 * 1024, 0x7f));
  t.after(close);
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_RELEASE_BASE: base, ZUNO_BINARY: undefined, ZUNO_VERSION: undefined });
  t.after(restore);
  const bin = await ensureZunoBinary({ binaryUpdate: "latest", preferGlobalBinary: false });
  assert.equal(bin, path.join(home, "sdk", `${process.platform}-${process.arch}`, "zuno"));
  assert.equal(cachedBinaryVersion(), "1.2.3");
  assert.equal(zunoBinaryUsable(bin), true);
});

test("binaryUpdate latest reuses matching cache without download", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const cacheDir = path.join(home, "sdk", `${process.platform}-${process.arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, "zuno"), Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  fs.writeFileSync(path.join(cacheDir, "version.txt"), "1.2.3\n");
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url === "/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      const target = process.platform === "darwin"
        ? (process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin")
        : process.platform === "linux"
          ? (process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu")
          : (process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc");
      res.end(JSON.stringify({ version: "1.2.3", assets: [{ target, name: "zuno.zip" }] }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_RELEASE_BASE: `http://127.0.0.1:${(server.address() as any).port}`, ZUNO_BINARY: undefined, ZUNO_VERSION: undefined });
  t.after(restore);
  const bin = await ensureZunoBinary({ binaryUpdate: "latest", preferGlobalBinary: false });
  assert.equal(bin, path.join(cacheDir, "zuno"));
  assert.equal(hits, 1);
});

test("binaryUpdate latest prefers global PATH when enabled", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const bindir = path.join(dir, "bin");
  fs.mkdirSync(bindir, { recursive: true });
  const globalBin = path.join(bindir, "zuno");
  fs.writeFileSync(globalBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const cacheDir = path.join(home, "sdk", `${process.platform}-${process.arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, "zuno"), Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  fs.writeFileSync(path.join(cacheDir, "version.txt"), "1.0.0\n");
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.writeHead(404); res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_RELEASE_BASE: `http://127.0.0.1:${(server.address() as any).port}`, ZUNO_BINARY: undefined, ZUNO_VERSION: undefined, PATH: `${bindir}:${process.env.PATH ?? ""}` });
  t.after(restore);
  const bin = await ensureZunoBinary({ binaryUpdate: "latest", preferGlobalBinary: true });
  assert.equal(bin, globalBin);
  assert.equal(hits, 0);
});

test("uses cached binary by default when global exists (no explicit binary)", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const bindir = path.join(dir, "bin");
  fs.mkdirSync(bindir, { recursive: true });
  const globalBin = path.join(bindir, "zuno");
  fs.writeFileSync(globalBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const cacheDir = path.join(home, "sdk", `${process.platform}-${process.arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheBin = path.join(cacheDir, "zuno");
  fs.writeFileSync(cacheBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_BINARY: undefined, ZUNO_RELEASE_BASE: undefined, ZUNO_VERSION: undefined, PATH: `${bindir}:${process.env.PATH ?? ""}` });
  t.after(restore);
  const bin = await ensureZunoBinary();
  assert.equal(bin, cacheBin);
});

test("can prefer cache over global when preferGlobalBinary is false", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const bindir = path.join(dir, "bin");
  fs.mkdirSync(bindir, { recursive: true });
  const globalBin = path.join(bindir, "zuno");
  fs.writeFileSync(globalBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const cacheDir = path.join(home, "sdk", `${process.platform}-${process.arch}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheBin = path.join(cacheDir, "zuno");
  fs.writeFileSync(cacheBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_BINARY: undefined, ZUNO_RELEASE_BASE: undefined, ZUNO_VERSION: undefined, PATH: `${bindir}:${process.env.PATH ?? ""}` });
  t.after(restore);
  const bin = await ensureZunoBinary({ preferGlobalBinary: false });
  assert.equal(bin, cacheBin);
});

test("explicit ZUNO_BINARY wins over global PATH", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const bindir = path.join(dir, "bin");
  fs.mkdirSync(bindir, { recursive: true });
  const globalBin = path.join(bindir, "zuno");
  fs.writeFileSync(globalBin, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const explicit = path.join(dir, "explicit-zuno");
  fs.writeFileSync(explicit, Buffer.alloc(128 * 1024, 0x7f), { mode: 0o755 });
  const restore = withEnv({ ZUNO_BINARY: explicit, ZUNO_HOME: path.join(dir, "home"), ZUNO_RELEASE_BASE: undefined, ZUNO_VERSION: undefined, PATH: `${bindir}:${process.env.PATH ?? ""}` });
  t.after(restore);
  const bin = await ensureZunoBinary();
  assert.equal(bin, explicit);
});

test("download retries transient manifest and zip failures", async (t) => {
  if (process.platform === "win32") return;
  const dir = sandbox(t);
  const home = path.join(dir, "home");
  const zip = fakeZip({ zuno: Buffer.alloc(128 * 1024, 0x7f) });
  let manifestHits = 0;
  let zipHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/latest.json") {
      manifestHits++;
      if (manifestHits === 1) { res.writeHead(502); res.end(); return; }
      const target = process.platform === "darwin"
        ? (process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin")
        : process.platform === "linux"
          ? (process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu")
          : (process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "9.9.9", assets: [{ target, name: "zuno.zip", url: `http://127.0.0.1:${(server.address() as any).port}/zuno.zip` }] }));
      return;
    }
    if (req.url === "/zuno.zip") {
      zipHits++;
      if (zipHits === 1) { res.writeHead(503); res.end(); return; }
      res.writeHead(200); res.end(zip); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const restore = withEnv({ ZUNO_HOME: home, ZUNO_RELEASE_BASE: `http://127.0.0.1:${(server.address() as any).port}`, ZUNO_BINARY: undefined, ZUNO_VERSION: undefined, PATH: "/usr/bin:/bin" });
  t.after(restore);
  const bin = await ensureZunoBinary({ preferGlobalBinary: false });
  assert.equal(bin, path.join(home, "sdk", `${process.platform}-${process.arch}`, "zuno"));
  assert.equal(cachedBinaryVersion(), "9.9.9");
  assert.ok(manifestHits >= 2);
  assert.ok(zipHits >= 2);
});
