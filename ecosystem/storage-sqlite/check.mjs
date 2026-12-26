import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { sqlite } from "@usex/raft-storage-sqlite";
it("reopens a persisted database and deletes keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raft-storage-"));
  const path = join(dir, "test.db");
  try {
    const first = sqlite(path);
    try {
      await first.set("state:1", "ok");
    } finally {
      first.close();
    }
    const next = sqlite(path);
    try {
      assert.deepEqual(await next.keys("state:*"), ["state:1"]);
      assert.equal(await next.get("state:1"), "ok");
      await next.del("state:1");
      assert.equal(await next.get("state:1"), null);
    } finally {
      next.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
