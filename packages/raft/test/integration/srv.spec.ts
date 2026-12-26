import { vi, it, expect } from "vitest";
import { discoverSrv } from "../../src";
const record = { name: "Node-1.Raft.Svc.", port: 9200, priority: 1, weight: 0 };
it("resolves SRV targets to stable IDs and rejects conflicting addresses", async () => {
  const resolve = vi.fn(async () => [record, record]);
  const first = (name: string) => name.split(".")[0]!;
  const service = "_raft._tcp.example.org";
  expect(await discoverSrv(service, first, resolve)).toEqual({
    "node-1": { host: "node-1.raft.svc", port: 9200 },
  });
  expect(resolve).toHaveBeenCalledWith(service);
  await expect(
    discoverSrv(service, first, async () => [
      record,
      { ...record, port: 9201 },
    ]),
  ).rejects.toThrow("Ambiguous");
  await expect(
    discoverSrv(service, first, async () => [{ ...record, name: "." }]),
  ).rejects.toThrow("No SRV");
  await expect(
    discoverSrv(service, first, async () => [{ ...record, name: "bad/path" }]),
  ).rejects.toThrow("Invalid DNS");
});
