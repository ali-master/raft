import { Database } from "bun:sqlite";
import { SQLiteStorage, RaftNode, LevelStorage } from "../../src";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect } from "vitest";
import type { RaftStorage } from "../../src";
import { createTestConfig } from "../shared/test-utils";
import { getGlobalRedisContext } from "../shared/test-setup";

async function exerciseStorage(storage: RaftStorage) {
  const dir = await mkdtemp(join(tmpdir(), "raft-storage-"));
  const id = dir.split("/").pop()!;
  const config = createTestConfig({
    clusterId: id,
    nodeId: id,
    peers: [id],
    storage,
  });
  config.redis.keyPrefix = `${id}:`;
  config.persistence = {
    ...config.persistence,
    walEnabled: false,
    dataDir: dir,
  };
  let values: number[] = [];
  const state = {
    apply: async (n: number) => {
      values.push(n);
    },
    applySnapshot: async (data: Buffer) => {
      values = JSON.parse(data.toString());
    },
    getSnapshotData: async () => Buffer.from(JSON.stringify(values)),
  };
  let node = new RaftNode(config, state);
  try {
    await node.start();
    await node.forceElection();
    await node.appendLog(1);
    const prefix = `${id}:${id}:`;
    expect(await storage.get(`${prefix}state`)).toBeTruthy();
    expect(await storage.keys(`${prefix}log:*`)).toHaveLength(2);
    expect(
      await getGlobalRedisContext().redis.get(`${prefix}state`),
    ).toBeNull();
    await node.createSnapshot();
    expect(await storage.keys(`${prefix}log:*`)).toHaveLength(0);
    await node.appendLog(2);
    const term = node.getCurrentTerm();
    await node.stop();
    values = [];
    node = new RaftNode(config, state);
    await node.start();
    expect(values).toEqual([1, 2]);
    expect(node.getCurrentTerm()).toBe(term);
    expect(node.getLastApplied()).toBe(3);
  } finally {
    await node.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

it("persists hard state and the log in the supplied adapter", async () => {
  const data = new Map<string, string>();
  const storage: RaftStorage = {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => data.set(k, v),
    del: vi.fn(async (...keys: string[]) => {
      for (const key of keys) data.delete(key);
    }),
    keys: async (pattern) =>
      [...data.keys()].filter((k) => k.startsWith(pattern.slice(0, -1))),
  };
  await exerciseStorage(storage);
  expect(storage.del).toHaveBeenCalled();
});

it("persists the SQLite adapter after closing and reopening a real file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raft-sqlite-"));
  const file = join(dir, "node.sqlite");
  let db = new Database(file, { create: true });
  try {
    const storage = new SQLiteStorage(db);
    await exerciseStorage(storage);
    await storage.set("k%_:الف", "سلام");
    await storage.set("k12:other", "x");
    await storage.set("k%_:الف", "updated");
    db.close();
    db = new Database(file);
    const reopened = new SQLiteStorage(db);
    expect(await reopened.keys("k%_:*")).toEqual(["k%_:الف"]);
    expect(await reopened.get("k%_:الف")).toBe("updated");
    await reopened.del("k%_:الف", "k12:other");
    expect(await reopened.get("k%_:الف")).toBeNull();
    expect(await reopened.get("k12:other")).toBeNull();
    await expect(reopened.keys("invalid")).rejects.toThrow("wildcard");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("uses ordered Level keys and synchronous batches for node recovery", async () => {
  const data = new Map<string, string>();
  const db = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: string, options: { sync: true }) => {
      expect(options.sync).toBe(true);
      data.set(key, value);
    },
    batch: async (
      ops: Array<{ type: "del"; key: string }>,
      options: { sync: true },
    ) => {
      expect(options.sync).toBe(true);
      for (const op of ops) data.delete(op.key);
    },
    async *keys({ gte }: { gte: string }) {
      for (const key of [...data.keys()].sort()) if (key >= gte) yield key;
    },
  };
  const storage = new LevelStorage(db);
  await storage.set("z:other", "untouched");
  await exerciseStorage(storage);
  expect(await storage.get("z:other")).toBe("untouched");
  expect(await storage.get("missing")).toBeNull();
  await expect(storage.keys("invalid")).rejects.toThrow("wildcard");
});
