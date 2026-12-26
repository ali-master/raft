import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { MultiRaft } from "../../src";
import { createTestConfig } from "../shared/test-utils";

class Counter {
  value = 0;
  async apply(n: number) {
    this.value += n;
  }
  async applySnapshot(data: Buffer) {
    this.value = Number(data.toString());
  }
  async getSnapshotData() {
    return Buffer.from(String(this.value));
  }
}

it("isolates MultiRaft groups on one node through stop and recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "multi-raft-"));
  const id = dir.split("/").pop()!;
  const config = createTestConfig({ clusterId: id, nodeId: id, peers: [id] });
  config.persistence.dataDir = dir;
  let groups = new MultiRaft<number>(config);
  try {
    const first = groups.createGroup("a", new Counter());
    const second = groups.createGroup("../a", new Counter());
    expect(() => groups.createGroup("a", new Counter())).toThrow("unique");
    expect(groups.getGroup("a")).toBe(first);
    expect(first.storage).toBe(second.storage);
    await Promise.all([first.start(), second.start()]);
    await Promise.all([first.forceElection(), second.forceElection()]);
    await Promise.all([first.appendLog(1), second.appendLog(4)]);
    await first.createSnapshot();
    await first.stop();
    await second.appendLog(3);
    await groups.close();
    expect(second.isRunning()).toBe(false);
    expect(() => groups.createGroup("b", new Counter())).toThrow("open");
    groups = new MultiRaft<number>(config);
    const a = new Counter();
    const b = new Counter();
    await groups.createGroup("a", a).start();
    await groups.createGroup("../a", b).start();
    expect([a.value, b.value]).toEqual([1, 7]);
  } finally {
    await groups.close();
    await rm(dir, { recursive: true, force: true });
  }
});
