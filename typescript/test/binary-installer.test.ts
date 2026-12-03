import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { zunoBinaryUsable } = await import("../dist/runtime/binary-installer.js");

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
