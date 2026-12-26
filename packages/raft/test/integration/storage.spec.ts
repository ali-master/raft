import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect } from "vitest";
import {  RaftNode } from "../../src";
import type {RaftStorage} from "../../src";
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
  config.redis.keyPrefix = `${id  }:`;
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
    const prefix = `${id  }:${  id  }:`;
    expect(await storage.get(`${prefix  }state`)).toBeTruthy();
    expect(await storage.keys(`${prefix  }log:*`)).toHaveLength(2);
    expect(
      await getGlobalRedisContext().redis.get(`${prefix  }state`),
    ).toBeNull();
    await node.createSnapshot();
    expect(await storage.keys(`${prefix  }log:*`)).toHaveLength(0);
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
