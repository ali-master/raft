import { vi, it, expect } from "vitest";
import { recoverDisaster } from "../../src";
import { encodeArchive } from "../../src/persistence/recovery-archive";

function source(clusterId: string, baseIndex: number, value: string) {
  return async () =>
    encodeArchive({
      clusterId,
      baseIndex,
      appliedIndex: baseIndex,
      snapshot: Buffer.from(value).toString("base64"),
      entries: [],
    });
}
function plan() {
  return {
    clusterId: "orders",
    index: 10,
    sources: [
      async () => Buffer.from("broken"),
      source("billing", 10, "ok"),
      source("orders", 9, "ok"),
      source("orders", 10, "bad"),
      source("orders", 10, "ok"),
    ],
    create: vi.fn(async () => ({
      value: "",
      async apply(command: string) {
        this.value = command;
      },
      async applySnapshot(bytes: Buffer) {
        this.value = bytes.toString();
      },
      async getSnapshotData() {
        return Buffer.from(this.value);
      },
    })),
    verify: async (machine: { value: string }) => machine.value === "ok",
    discard: vi.fn(async () => {}),
  };
}
it("rejects foreign, corrupt and stale backups before allocating, isolates failed restores", async () => {
  const options = plan();
  const result = await recoverDisaster(options);
  expect(result.source).toBe(4);
  expect(result.machine.value).toBe("ok");
  expect(options.create).toHaveBeenCalledTimes(2);
  expect(options.discard).toHaveBeenCalledOnce();
});
it("never silently rolls back or promotes unverified data", async () => {
  const options = plan();
  options.sources.pop();
  await expect(recoverDisaster(options)).rejects.toThrow("No verified restore");
  expect(options.discard).toHaveBeenCalledOnce();
});
