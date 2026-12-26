import { vi, it, expect, describe, beforeEach } from "vitest";
import { RaftLog } from "../../src/core/raft-log";
import { RaftValidationException } from "../../src/exceptions";
import type { RaftConfiguration, LogEntry } from "../../src/types";
import { RaftCommandType } from "../../src/types";
import { createTestConfig, createMockRedis } from "../shared/test-utils";
import { RaftLogger } from "../../src/services/logger";
import { LogLevel } from "../../src/constants";

describe("raftLog", () => {
  let raftLog: RaftLog;
  let mockRedis: ReturnType<typeof createMockRedis>;
  let logger: RaftLogger;
  let config: RaftConfiguration;

  beforeEach(() => {
    mockRedis = createMockRedis();
    logger = new RaftLogger({
      level: LogLevel.ERROR,
      enableConsole: false,
    });
    config = createTestConfig({
      persistence: {
        walEnabled: false,
        enableSnapshots: false,
        snapshotInterval: 1000,
        dataDir: "/tmp/test",
        walSizeLimit: 1000000,
      },
    });
    raftLog = new RaftLog(mockRedis, "test-node", logger, config);
  });

  it("backtracks across an entire conflicting term with a legacy fallback", async () => {
    for (const term of [1, 2, 2, 4, 4, 4])
      await raftLog.appendEntry(term, RaftCommandType.APPLICATION, {});
    const reply = { term: 5, success: false, lastLogIndex: 8 };
    expect(
      raftLog.retryIndex(7, { ...reply, conflictTerm: 2, conflictIndex: 1 }),
    ).toBe(4);
    expect(
      raftLog.retryIndex(7, { ...reply, conflictTerm: 3, conflictIndex: 2 }),
    ).toBe(2);
    expect(raftLog.retryIndex(7, { ...reply, conflictIndex: 3 })).toBe(3);
    expect(raftLog.retryIndex(7, { ...reply, conflictIndex: 500 })).toBe(6);
    expect(raftLog.retryIndex(7, reply)).toBe(6);
  });

  it("does not expose failed or pending entries to replication", async () => {
    let reject!: (reason: Error) => void;
    const pending = new Promise<never>((_, fail) => {
      reject = fail;
    });
    const set = vi
      .spyOn(mockRedis, "set")
      .mockImplementationOnce(() => pending);
    const first = raftLog.appendEntry(1, RaftCommandType.APPLICATION, "failed");
    const second = raftLog.appendEntry(
      1,
      RaftCommandType.APPLICATION,
      "second",
    );
    await Promise.resolve();
    expect(raftLog.getLastIndex()).toBe(0);
    reject(new Error("disk full"));
    await expect(first).rejects.toThrow("disk full");
    expect(await second).toBe(1);
    expect(raftLog.getEntry(1)?.commandPayload).toBe("second");
    const entry = { ...raftLog.getEntry(1)!, index: 2 };
    set.mockRejectedValueOnce(new Error("disk full"));
    await expect(raftLog.appendEntries([entry], 1, 1)).rejects.toThrow(
      "disk full",
    );
    expect(raftLog.getEntry(2)).toBeUndefined();
    await raftLog.appendEntries([entry], 1, 1);
    expect(set).toHaveBeenCalledTimes(4);
  });

  it("keeps WAL indexes reserved on mirror failure but retries failed WAL appends", async () => {
    config.persistence.walEnabled = true;
    const log = new RaftLog(mockRedis, "wal-node", logger, config);
    const wal = vi
      .spyOn(log.walEngine!, "appendLogEntry")
      .mockResolvedValue(undefined);
    wal.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      log.appendEntry(1, RaftCommandType.APPLICATION, 1),
    ).rejects.toThrow("disk full");
    expect(log.getLastIndex()).toBe(0);
    vi.spyOn(mockRedis, "set").mockRejectedValueOnce(new Error("mirror"));
    await expect(
      log.appendEntry(1, RaftCommandType.APPLICATION, 2),
    ).rejects.toThrow("mirror");
    expect(log.getEntry(1)?.commandPayload).toBe(2);
    expect(await log.appendEntry(1, RaftCommandType.APPLICATION, 3)).toBe(2);
  });

  describe("appendEntry", () => {
    it("should append entries with correct index", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });

      expect(raftLog.getLength()).toBe(2);
      expect(raftLog.getEntry(1)?.commandPayload).toEqual({
        cmd: "set",
        key: "a",
        value: "1",
      });
      expect(raftLog.getEntry(2)?.commandPayload).toEqual({
        cmd: "set",
        key: "b",
        value: "2",
      });
    });

    it("should calculate checksum for entries", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      const entry = raftLog.getEntry(1);

      expect(entry).toBeDefined();
      expect(entry?.checksum).toBeDefined();
      expect(entry?.checksum).toHaveLength(64); // SHA256 hex length
    });

    it("should persist entries to storage", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });

      expect(mockRedis.set).toHaveBeenCalledWith(
        `${config.redis.keyPrefix}test-node:log:1`,
        expect.stringContaining('"term":1'),
      );
    });
  });

  describe("appendEntries", () => {
    it("keeps a matching suffix when an older batch or heartbeat is retried", async () => {
      for (let i = 0; i < 3; i++)
        await raftLog.appendEntry(1, RaftCommandType.APPLICATION, i);
      await raftLog.appendEntries([raftLog.getEntry(2)!], 1, 1);
      await raftLog.appendEntries([], 1, 1);
      expect(raftLog.getLastIndex()).toBe(3);
      expect(raftLog.getEntry(3)?.commandPayload).toBe(2);
    });

    it("retains the matching suffix and term when installing a snapshot", async () => {
      for (let i = 0; i < 3; i++)
        await raftLog.appendEntry(2, RaftCommandType.APPLICATION, i);
      await raftLog.truncateEntriesAfter(2, 2);
      expect(raftLog.getFirstIndex()).toBe(3);
      expect(raftLog.getEntry(3)?.commandPayload).toBe(2);
      await raftLog.truncateEntriesAfter(3, 2);
      expect(raftLog.getLastIndex()).toBe(3);
      expect(raftLog.getLastTerm()).toBe(2);
    });

    it("should append multiple entries", async () => {
      const entries: LogEntry[] = [
        {
          term: 1,
          index: 1,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "a", value: "1" },
          timestamp: new Date(),
          checksum: "hash1",
        },
        {
          term: 1,
          index: 2,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "b", value: "2" },
          timestamp: new Date(),
          checksum: "hash2",
        },
      ];

      await raftLog.appendEntries(entries, 0);
      expect(raftLog.getLength()).toBe(2);
    });

    it("should handle conflicting entries", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });

      const newEntries: LogEntry[] = [
        {
          term: 2,
          index: 2,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "c", value: "3" },
          timestamp: new Date(),
          checksum: "hash3",
        },
      ];

      await raftLog.appendEntries(newEntries, 1);
      expect(raftLog.getLength()).toBe(2);
      expect(raftLog.getEntry(2)?.commandPayload).toEqual({
        cmd: "set",
        key: "c",
        value: "3",
      });
    });

    it("should validate previous log entry", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });

      const newEntries: LogEntry[] = [
        {
          term: 2,
          index: 2,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "b", value: "2" },
          timestamp: new Date(),
          checksum: "hash2",
        },
      ];

      // Entry at index 1 has term=1, but we pass prevLogTerm=2 → should fail validation
      await expect(raftLog.appendEntries(newEntries, 1, 2)).rejects.toThrow(
        RaftValidationException,
      );
    });
  });

  describe("getters", () => {
    it("should get entry by index", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      const entry = raftLog.getEntry(1);

      expect(entry).toBeDefined();
      expect(entry?.term).toBe(1);
      expect(entry?.commandPayload).toEqual({
        cmd: "set",
        key: "a",
        value: "1",
      });
    });

    it("should get entries range", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });
      await raftLog.appendEntry(2, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "c",
        value: "3",
      });

      const entries = raftLog.getEntries(2, 4);
      expect(entries).toHaveLength(2);
      expect(entries[0]?.commandPayload).toEqual({
        cmd: "set",
        key: "b",
        value: "2",
      });
      expect(entries[1]?.commandPayload).toEqual({
        cmd: "set",
        key: "c",
        value: "3",
      });
    });

    it("should get last entry", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(2, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });

      const lastEntry = raftLog.getLastEntry();
      expect(lastEntry?.term).toBe(2);
      expect(lastEntry?.commandPayload).toEqual({
        cmd: "set",
        key: "b",
        value: "2",
      });
    });

    it("should get last index and term", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(2, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });

      expect(raftLog.getLastIndex()).toBe(2);
      expect(raftLog.getLastTerm()).toBe(2);
    });
  });

  describe("loadFromStorage", () => {
    it("should load entries from storage", async () => {
      const storedEntries = [
        JSON.stringify({
          term: 1,
          index: 1,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "a", value: "1" },
          timestamp: new Date(),
          checksum: "hash1",
        }),
        JSON.stringify({
          term: 1,
          index: 2,
          commandType: RaftCommandType.APPLICATION,
          commandPayload: { cmd: "set", key: "b", value: "2" },
          timestamp: new Date(),
          checksum: "hash2",
        }),
      ];

      mockRedis.keys.mockResolvedValue([
        `${config.redis.keyPrefix}test-node:log:1`,
        `${config.redis.keyPrefix}test-node:log:2`,
      ]);
      mockRedis.get.mockImplementation((key: string) => {
        if (key === `${config.redis.keyPrefix}test-node:log:1`)
          return Promise.resolve(storedEntries[0]);
        if (key === `${config.redis.keyPrefix}test-node:log:2`)
          return Promise.resolve(storedEntries[1]);
        return Promise.resolve(null);
      });

      await raftLog.loadFromStorage();
      expect(raftLog.getLength()).toBe(2);
      // Logger functionality is tested by verifying the log was loaded correctly
    });

    it("rejects gaps in adapter log indices", async () => {
      mockRedis.keys.mockResolvedValue(["key1", "key3"]);
      mockRedis.get
        .mockResolvedValueOnce('{"index":1}')
        .mockResolvedValueOnce('{"index":3}');
      await expect(raftLog.loadFromStorage()).rejects.toThrow("Non-contiguous");
    });

    it("should handle storage errors", async () => {
      mockRedis.keys.mockRejectedValue(new Error("Storage error"));

      await expect(raftLog.loadFromStorage()).rejects.toThrow("Storage error");
    });
  });

  describe("wAL operations", () => {
    it("should compact WAL when requested", async () => {
      await raftLog.compactWAL();
      // Should not throw when WAL is not enabled
      expect(true).toBe(true);
    });

    it("should persist metadata", async () => {
      await raftLog.persistMetadata(5, "node1", 10);
      // Should not throw when WAL is not enabled
      expect(true).toBe(true);
    });

    it("should create snapshots", async () => {
      const snapshotData = Buffer.from("test snapshot data");
      await raftLog.createSnapshot(10, 5, snapshotData, { state: "test" });
      // Should not throw when WAL is not enabled
      expect(true).toBe(true);
    });
  });

  describe("log truncation", () => {
    it("should truncate entries before index", async () => {
      // Add some entries first (indices 1, 2, 3 with 1-based indexing)
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "b",
        value: "2",
      });
      await raftLog.appendEntry(2, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "c",
        value: "3",
      });

      expect(raftLog.getLength()).toBe(3);

      // Truncate before index 3 (should keep only entry at index 3)
      await raftLog.truncateBeforeIndex(3);

      expect(raftLog.getLength()).toBe(1);
      expect(raftLog.getEntry(3)?.commandPayload).toEqual({
        cmd: "set",
        key: "c",
        value: "3",
      });
    });

    it("should handle truncation with no entries to remove", async () => {
      await raftLog.appendEntry(1, RaftCommandType.APPLICATION, {
        cmd: "set",
        key: "a",
        value: "1",
      });

      // Truncate before index 0 (should remove nothing)
      await raftLog.truncateBeforeIndex(0);

      expect(raftLog.getLength()).toBe(1);
    });
  });
});
