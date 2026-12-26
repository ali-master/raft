import { randomBytes } from "node:crypto";
import { rm, readFile, readdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect } from "vitest";
import {
  RaftLogger,
  RaftCommandType,
  MemoryStorage,
  LogLevel,
  AtRestKeys,
} from "../../src";
import { RaftLog } from "../../src/core/raft-log";
import { createTestConfig } from "../shared/test-utils";

const ring = () => new AtRestKeys("one", { one: randomBytes(32) });
it("requires the correct key and storage purpose", () => {
  const keys = ring();
  expect(() => new AtRestKeys("one", { one: Buffer.alloc(1) })).toThrow();
  expect(JSON.stringify(keys)).toBe("{}");
  const encoded = keys.seal(Buffer.from("secret"), "wal");
  expect(keys.seal(Buffer.from("secret"), "wal")).not.toBe(encoded);
  expect(() => keys.open(encoded, "mirror")).toThrow();
  expect(() => ring().open(encoded, "wal")).toThrow();
  expect(() => keys.open("plaintext", "wal")).toThrow();
});

it.each([true, false])(
  "recovers encrypted commands from WAL or adapter (WAL %s)",
  async (walEnabled) => {
    const dir = await mkdtemp(join(tmpdir(), "raft-encryption-"));
    const logger = new RaftLogger({
      level: LogLevel.ERROR,
      enableConsole: false,
    });
    const store = new MemoryStorage();
    const config = createTestConfig({ nodeId: "n" });
    config.persistence = {
      ...config.persistence,
      walEnabled,
      walCompression: true,
      dataDir: dir,
      encryption: ring(),
    };
    const open = () => new RaftLog(store, "n", logger, config);
    try {
      const first = open();
      await first.initializeWALEngine();
      const payload = "private command".repeat(200);
      await first.appendEntry(1, RaftCommandType.APPLICATION, payload);
      await first.closeWAL();
      const [key] = await store.keys(`${config.redis.keyPrefix ?? ""}n:log:*`);
      expect(await store.get(key!)).toMatch(/^enc1:one:/);
      if (walEnabled) {
        const file = (await readdir(dir)).find((name) => name.endsWith(".wal"));
        expect(await readFile(join(dir, file!), "utf8")).toMatch(/^enc1:one:/);
      }
      const second = open();
      await second.initializeWALEngine();
      await second.loadFromStorage();
      expect(second.getEntry(1)?.commandPayload).toBe(payload);
      await second.closeWAL();
      config.persistence.encryption = ring();
      const wrong = open();
      await expect(
        (async () => {
          await wrong.initializeWALEngine();
          await wrong.loadFromStorage();
        })(),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("rotates only to valid new key IDs and keeps older data readable", async () => {
  vi.useFakeTimers();
  const error = vi.fn();
  const keys = ring();
  const bytes = Buffer.from("state");
  const old = keys.seal(bytes, "snapshot");
  const next = randomBytes(32);
  const load = vi
    .fn()
    .mockResolvedValueOnce({ id: "next", key: next })
    .mockRejectedValueOnce(new Error("provider"))
    .mockResolvedValueOnce({ id: "next", key: randomBytes(32) })
    .mockResolvedValue({ id: "bad", key: Buffer.alloc(1) });
  const stop = keys.startRotation(1000, load, error);
  try {
    expect(() => keys.startRotation(1000, load, error)).toThrow();
    await vi.advanceTimersByTimeAsync(4000);
    expect(error).toHaveBeenCalledTimes(3);
    expect(keys.open(old, "snapshot")).toEqual(bytes);
    const latest = keys.seal(bytes, "snapshot");
    expect(new AtRestKeys("next", { next }).open(latest, "snapshot")).toEqual(
      bytes,
    );
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
