import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { it } from "node:test";
import { createApp } from "@usex/create-raft-app";
it("creates an independent app, refuses overwrite and resumes committed state", () => {
  const dir = mkdtempSync(join(tmpdir(), "raft-create-"));
  try {
    const cwd = createApp(join(dir, "example"));
    assert.throws(() => createApp(cwd), /EEXIST/);
    const start = () =>
      execFileSync(process.execPath, ["main.mjs"], {
        cwd,
        encoding: "utf8",
        timeout: 20000,
      });
    assert.match(start(), /Counter = 1\b/);
    assert.match(start(), /Counter = 2\b/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
