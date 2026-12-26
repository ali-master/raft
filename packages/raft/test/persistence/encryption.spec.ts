import { randomBytes } from "node:crypto";
import { rm, readFile, readdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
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
      const [key] = await store.keys(
        `${config.redis.keyPrefix ?? ""  }n:log:*`,
      );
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
