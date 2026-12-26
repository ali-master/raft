import type {
  RaftStorage,
  RaftConfiguration,
  RaftCommandType,
  LogEntry,
  ConfigurationChangePayload,
  AppendEntriesResponse,
} from "../types";
import {
  RaftValidationException,
  RaftReplicationException,
} from "../exceptions";
import type { RaftLogger } from "../services";
import { WALRecovery, WALEngine } from "../persistence";
import type { WALSnapshot, WALOptions, WALMetadata } from "../persistence";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { calculateChecksum } from "../utils";

export class RaftLog<TCommand = unknown> {
  private entries: LogEntry<TCommand>[] = [];
  private snapshotTerm = 0;
  private logStartIndex: number = 1; // Represents the index of entries[0] in the overall log (1-based per Raft spec)
  private readonly storage: RaftStorage;
  private readonly nodeId: string;
  private readonly logger: RaftLogger;
  private walEngine?: WALEngine<TCommand>;
  private walRecovery?: WALRecovery<TCommand>;
  private readonly config: RaftConfiguration;

  constructor(
    storage: RaftStorage,
    nodeId: string,
    logger: RaftLogger,
    config: RaftConfiguration,
  ) {
    this.storage = storage;
    this.nodeId = nodeId;
    this.logger = logger;
    this.config = config;

    if (config.persistence.walEnabled) {
      this.initializeWAL();
    }
  }

  private writes = Promise.resolve();

  private enqueue<T>(write: () => Promise<T>): Promise<T> {
    const result = this.writes.then(write);
    this.writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async persistAndPublish(entry: LogEntry<TCommand>) {
    if (this.walEngine) {
      // Recovery uses the WAL. Never reuse its index if mirroring subsequently fails.
      await this.walEngine.appendLogEntry(entry);
      this.entries.push(entry);
      await this.persistEntry(entry);
    } else {
      await this.persistEntry(entry);
      this.entries.push(entry);
    }
  }

  public appendEntry(
    term: number,
    commandType: RaftCommandType,
    commandPayload: TCommand | ConfigurationChangePayload,
  ): Promise<number> {
    return this.enqueue(() =>
      this.appendLocal(term, commandType, commandPayload),
    );
  }

  private async appendLocal(
    term: number,
    commandType: RaftCommandType,
    commandPayload: TCommand | ConfigurationChangePayload,
  ): Promise<number> {
    const index = this.logStartIndex + this.entries.length;
    const entry: LogEntry<TCommand> = {
      term,
      index,
      commandType,
      commandPayload,
      timestamp: new Date(),
      checksum: calculateChecksum(commandPayload), // Checksum is based on the payload
    };

    await this.persistAndPublish(entry);

    this.logger.debug("Log entry appended", {
      index: entry.index,
      term: entry.term,
      nodeId: this.nodeId,
    });

    return entry.index;
  }

  public appendEntries(
    entries: LogEntry<TCommand>[],
    prevLogIndex: number,
    prevLogTerm?: number,
  ): Promise<boolean> {
    return this.enqueue(() =>
      this.appendRemote(entries, prevLogIndex, prevLogTerm),
    );
  }

  private async appendRemote(
    entries: LogEntry<TCommand>[],
    prevLogIndex: number,
    prevLogTerm?: number,
  ): Promise<boolean> {
    try {
      // Validate previous log entry
      if (
        prevLogIndex >= 0 &&
        !this.isValidPreviousEntry(prevLogIndex, prevLogTerm)
      ) {
        throw new RaftValidationException(
          "Previous log entry validation failed",
        );
      }

      for (const [offset, entry] of entries.entries()) {
        if (entry.index !== prevLogIndex + offset + 1) {
          throw new RaftValidationException(
            "Entries must have contiguous log indices",
          );
        }
      }
      for (const entry of entries) {
        const existing = this.getEntry(entry.index);
        if (existing?.term === entry.term) continue;
        if (existing) {
          const discarded = this.entries.splice(
            entry.index - this.logStartIndex,
          );
          await this.storage.del(
            ...discarded.map(
              (item) =>
                `${this.config.redis.keyPrefix ?? ""}${this.nodeId}:log:${item.index}`,
            ),
          );
        }
        await this.persistAndPublish(entry);
      }

      this.logger.debug("Multiple log entries appended", {
        count: entries.length,
        startIndex: prevLogIndex + 1,
        nodeId: this.nodeId,
      });

      return true;
    } catch (error) {
      // Re-throw validation errors as-is
      if (error instanceof RaftValidationException) {
        throw error;
      }

      this.logger.error("Failed to append entries", {
        error,
        nodeId: this.nodeId,
      });
      throw new RaftReplicationException(`Failed to append entries: ${error}`);
    }
  }

  public retryIndex(
    nextIndex: number,
    response: AppendEntriesResponse,
  ): number {
    const { conflictIndex, conflictTerm } = response;
    const fallback = Math.max(1, nextIndex - 1);
    if (
      conflictIndex === undefined ||
      !Number.isSafeInteger(conflictIndex) ||
      conflictIndex < 1
    )
      return fallback;
    if (conflictTerm !== undefined) {
      for (
        let i = Math.min(this.getLastIndex(), nextIndex - 2);
        i >= this.logStartIndex;
        i--
      ) {
        const term = this.getEntry(i)?.term;
        if (term === conflictTerm) return i + 1;
        if (term !== undefined && term < conflictTerm) break;
      }
    }
    return Math.min(fallback, conflictIndex);
  }

  public getEntry(index: number): LogEntry | undefined {
    if (
      index < this.logStartIndex ||
      index >= this.logStartIndex + this.entries.length
    ) {
      this.logger.info(
        "Attempted to get entry outside of in-memory log range",
        {
          requestedIndex: index,
          logStartIndex: this.logStartIndex,
          currentLogLength: this.entries.length,
        },
      );
      return undefined;
    }
    return this.entries[index - this.logStartIndex];
  }

  public getEntries(startIndex: number, endIndex?: number): LogEntry[] {
    const effectiveStartIndexInArray = Math.max(
      0,
      startIndex - this.logStartIndex,
    );
    const effectiveEndIndexInArray =
      endIndex !== undefined
        ? endIndex - this.logStartIndex
        : this.entries.length;

    if (effectiveStartIndexInArray >= effectiveEndIndexInArray) return [];
    return this.entries.slice(
      effectiveStartIndexInArray,
      effectiveEndIndexInArray,
    );
  }

  public getLastEntry(): LogEntry | undefined {
    if (this.entries.length === 0) {
      return undefined;
    }
    return this.entries[this.entries.length - 1];
  }

  public getLength(): number {
    // This should represent the number of entries *in memory*
    return this.entries.length;
  }

  public getTotalLogLength(): number {
    // This represents the logical length of the log, including what's covered by snapshots
    return this.logStartIndex + this.entries.length;
  }

  public getFirstIndex(): number {
    // Returns the first index available in the in-memory log (which is logStartIndex),
    // or the index *after* the last snapshot if the in-memory log is empty but a snapshot was loaded.
    return this.logStartIndex;
  }

  public setFirstIndex(index: number, term = this.snapshotTerm): void {
    this.snapshotTerm = term;
    this.logger.info(
      `Setting RaftLog first index to: ${index}. Current logStartIndex: ${this.logStartIndex}`,
      { nodeId: this.nodeId },
    );

    if (
      index <= this.logStartIndex &&
      this.entries.length > 0 &&
      this.entries[0]!.index < index
    ) {
      // This case implies an overlap or setting to an already covered index,
      // ensure in-memory entries are consistent.
      this.logger.debug(
        "New first index requires adjusting in-memory entries.",
        { newFirstIndex: index, oldLogStartIndex: this.logStartIndex },
      );
    }

    const newInMemoryEntries = [];
    let removedCount = 0;
    for (const entry of this.entries) {
      if (entry.index >= index) {
        newInMemoryEntries.push(entry);
      } else {
        removedCount++;
      }
    }
    if (removedCount > 0) {
      this.logger.info(
        `Removed ${removedCount} in-memory entries now covered by snapshot up to index ${index - 1}.`,
        { nodeId: this.nodeId },
      );
    }
    this.entries = newInMemoryEntries;
    this.logStartIndex = index;

    // Note: Persisted log entries (e.g., in Redis) older than `index` should also be cleaned up.
    // This is currently handled by `truncateBeforeIndex` when a new snapshot is created.
    // If `setFirstIndex` is called after loading a snapshot on startup, `loadFromStorage` might have
    // loaded entries that are now effectively truncated by the loaded snapshot.
    // The current implementation of `loadFromStorage` loads all matching keys then sorts.
    // It might be more efficient if `loadFromStorage` itself was aware of `logStartIndex`
    // after a snapshot is loaded by `RaftNode.loadLatestSnapshotFromDisk`.
    // For now, this adjustment primarily affects newly appended/replicated entries.
  }

  public getLastIndex(): number {
    // Returns the last index in the in-memory log.
    if (this.entries.length === 0) {
      // If log is empty, the last known index is one less than the starting index.
      // If logStartIndex is 0 (never snapshotted, or fresh), then -1 might be returned.
      // Raft typically expects lastLogIndex to be >= 0 for a non-empty log.
      // If logStartIndex is from a snapshot, e.g. 100, and entries is empty, last index is 99.
      return this.logStartIndex > 0 ? this.logStartIndex - 1 : 0;
    }
    return this.entries[this.entries.length - 1]!.index;
  }

  public getLastTerm(): number {
    const lastEntry = this.getLastEntry();
    return lastEntry ? lastEntry.term : this.snapshotTerm;
  }

  private isValidPreviousEntry(
    prevLogIndex: number,
    prevLogTerm?: number,
  ): boolean {
    // prevLogIndex <= 0 means "beginning of log" (no previous entry to validate)
    if (prevLogIndex <= 0) {
      return true;
    }

    if (prevLogIndex === this.logStartIndex - 1) {
      return prevLogTerm === undefined || prevLogTerm === this.snapshotTerm;
    }

    // Account for logStartIndex offset when checking bounds
    if (
      prevLogIndex < this.logStartIndex ||
      prevLogIndex >= this.logStartIndex + this.entries.length
    ) {
      return false;
    }

    // If prevLogTerm is provided, validate it matches
    if (prevLogTerm !== undefined) {
      const entry = this.entries[prevLogIndex - this.logStartIndex];
      return entry !== undefined && entry.term === prevLogTerm;
    }

    return true;
  }

  private async persistEntry(entry: LogEntry): Promise<void> {
    const key = `${this.config.redis.keyPrefix ?? ""}${this.nodeId}:log:${entry.index}`;
    const json = JSON.stringify(entry);
    const encrypted = this.config.persistence.encryption?.seal(
      Buffer.from(json),
      key,
    );
    await this.storage.set(key, encrypted ?? json);
  }

  public async loadFromStorage(): Promise<WALMetadata | undefined> {
    try {
      // Try to recover from WAL first if enabled
      if (this.walRecovery) {
        const recoveryState = await this.walRecovery.recover();
        this.entries = recoveryState.logs as LogEntry<TCommand>[];
        this.logStartIndex =
          this.entries[0]?.index ??
          (recoveryState.lastSnapshot?.lastIncludedIndex ?? 0) + 1;
        this.snapshotTerm = recoveryState.lastSnapshot?.lastIncludedTerm ?? 0;
        this.logger.info("Log recovered from WAL", {
          entryCount: this.entries.length,
          nodeId: this.nodeId,
        });
        const { term, votedFor, commitIndex } = recoveryState;
        return { term, votedFor, commitIndex };
      }

      // Recover directly from the selected adapter with the WAL disabled.
      const pattern = `${this.config.redis.keyPrefix ?? ""}${this.nodeId}:log:*`;
      const keys = await this.storage.keys(pattern);

      const entries: LogEntry[] = [];
      for (const key of keys) {
        const data = await this.storage.get(key);
        if (data === null) throw new Error(`Missing log entry: ${key}`);
        const plaintext = this.config.persistence.encryption
          ?.open(data, key)
          .toString("utf8");
        entries.push(JSON.parse(plaintext ?? data));
      }

      this.entries = entries.sort(
        (a, b) => a.index - b.index,
      ) as LogEntry<TCommand>[];
      this.logStartIndex = this.entries[0]?.index ?? 1;
      if (
        !Number.isSafeInteger(this.logStartIndex) ||
        this.logStartIndex < 1 ||
        this.entries.some((entry, i) => entry.index !== this.logStartIndex + i)
      )
        throw new Error("Non-contiguous storage log");
      this.logger.info("Log loaded from storage", {
        entryCount: this.entries.length,
        nodeId: this.nodeId,
      });
    } catch (error) {
      this.logger.error("Failed to load log from storage", {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        nodeId: this.nodeId,
      });
      throw error;
    }
  }

  private initializeWAL(): void {
    const walOptions: WALOptions = {
      dataDir: this.config.persistence.dataDir,
      maxSegmentSize: 10 * 1024 * 1024, // 10MB
      maxWalSize: this.config.persistence.walSizeLimit,
      syncInterval: 0, // Acknowledgements must wait for the local WAL.
      ...(this.config.persistence.encryption && {
        encryption: this.config.persistence.encryption,
      }),
      compressionEnabled: this.config.persistence.walCompression ?? false,
      checksumEnabled: true,
    };

    this.walEngine = new WALEngine<TCommand>(walOptions, this.logger);
    this.walRecovery = new WALRecovery<TCommand>(this.walEngine, this.logger);
  }

  public async initializeWALEngine(): Promise<void> {
    if (this.walEngine) {
      await this.walEngine.initialize();
    }
  }

  public async closeWAL(): Promise<void> {
    if (this.walEngine) {
      await this.walEngine.close();
    }
  }

  public async inspectWAL() {
    return this.walEngine?.inspect();
  }

  public async compactWAL(): Promise<void> {
    if (this.walEngine) {
      await this.walEngine.compact();
    }
  }

  public async truncateBeforeIndex(index: number): Promise<void> {
    this.snapshotTerm = this.getEntry(index - 1)?.term ?? this.snapshotTerm;
    // Remove entries before the given index
    const entriesToRemove = this.entries.filter((e) => e.index < index);
    this.entries = this.entries.filter((e) => e.index >= index);

    // Update logStartIndex to reflect the new start of the in-memory log
    if (index > this.logStartIndex) {
      this.logStartIndex = index;
    }

    // Remove from Redis
    for (const entry of entriesToRemove) {
      const key = `${this.config.redis.keyPrefix ?? ""}${this.nodeId}:log:${entry.index}`;
      await this.storage.del(key);
    }

    // Truncate WAL if enabled
    // Note: WAL truncation logic might need to be more sophisticated,
    // ensuring that segments containing entries needed for snapshots are handled correctly.
    // For now, if `truncateBeforeIndex` is called after a snapshot, the WAL should
    // reflect that older entries are no longer primary.
    if (this.walEngine && entriesToRemove.length > 0) {
      // This assumes WAL's internal mechanism can handle truncation correctly based on log indices.
      // A direct mapping from log index to WAL sequence number might be needed for robust truncation.
      await this.walEngine.truncateLogEntriesBefore(index); // Assuming WALEngine has such a method or similar
    }

    this.logger.info(
      "Log truncated (before index), and old snapshots potentially removed.",
      {
        truncatedBeforeIndex: index,
        removedCount: entriesToRemove.length,
        nodeId: this.nodeId,
      },
    );

    // Clean up old on-disk snapshots
    // This is called after a *new* snapshot has been successfully created and persisted by RaftNode,
    // and RaftNode calls truncateBeforeIndex(newSnapshot.lastIncludedIndex + 1).
    // So, 'index' here is newSnapshot.lastIncludedIndex + 1. We want to delete snapshots
    // strictly older than newSnapshot.lastIncludedIndex.
    const deleteSnapshotsBeforeIndex = index - 1;
    const snapshotDir = this.config.persistence.dataDir;
    try {
      await fs.mkdir(snapshotDir, { recursive: true }); // Ensure dir exists
      const files = await fs.readdir(snapshotDir);
      const snapshotFiles = files.filter((file) =>
        file.match(/^snapshot-\d+-\d+\.snap$/),
      );

      for (const file of snapshotFiles) {
        const parts = file.replace(".snap", "").split("-");
        if (parts.length === 3) {
          // const snapTerm = parseInt(parts[1], 10); // Available if needed
          const snapIndex = parseInt(parts[2]!, 10);
          if (snapIndex < deleteSnapshotsBeforeIndex) {
            const filePathToDelete = path.join(snapshotDir, file);
            await fs.unlink(filePathToDelete);
            this.logger.info("Deleted old snapshot file", {
              filePath: filePathToDelete,
              deletedIndex: snapIndex,
              newSnapshotIndex: deleteSnapshotsBeforeIndex,
            });
          }
        }
      }
    } catch (error) {
      this.logger.error("Failed to clean up old snapshot files", {
        error,
        snapshotDir,
        deleteSnapshotsBeforeIndex,
      });
    }
  }

  public async truncateEntriesAfter(
    index: number,
    term: number,
  ): Promise<void> {
    let removedCount = 0;
    // Find the entry with the given index and term
    const existingEntryIndex = this.entries.findIndex(
      (e) => e.index === index && e.term === term,
    );

    if (existingEntryIndex !== -1) {
      // The snapshot replaces the prefix; a matching suffix remains valid.
      const entriesToKeep = this.entries.slice(existingEntryIndex + 1);
      removedCount = this.entries.length - entriesToKeep.length;
      this.entries = entriesToKeep;
    } else {
      // If no such entry exists, discard the entire log.
      // This happens if the follower's log is completely inconsistent with the snapshot.
      removedCount = this.entries.length;
      this.entries = [];
    }

    this.logStartIndex = index + 1;
    this.snapshotTerm = term;

    // Update Redis: remove the discarded entries
    // This is simplified; in a real scenario, you might remove a range of keys.
    // For now, we'll re-persist the (potentially empty) current log or clear all.
    // This part needs to be efficient.
    const allKeysPattern = `${this.config.redis.keyPrefix ?? ""}${this.nodeId}:log:*`;
    const keys = await this.storage.keys(allKeysPattern);
    if (keys.length > 0) {
      await this.storage.del(...keys);
    }
    for (const entry of this.entries) {
      await this.persistEntry(entry); // Re-persist remaining entries
    }

    // Truncate WAL entries that are no longer valid after snapshot installation.
    // We mark segments containing entries beyond the snapshot point for compaction,
    // and remove in-memory WAL entries that correspond to the discarded log entries.
    if (this.walEngine) {
      // Truncate all WAL log entries before the snapshot's last included index + 1
      // since the snapshot covers everything up to that point.
      await this.walEngine.truncateLogEntriesBefore(index + 1);
      this.logger.info("WAL truncated after snapshot installation", {
        snapshotIndex: index,
        snapshotTerm: term,
      });
    }

    this.logger.info("Log truncated (after index due to snapshot)", {
      retainedUpToIndex: index,
      retainedUpToTerm: term,
      removedCount,
      nodeId: this.nodeId,
    });
  }

  public async persistMetadata(
    term: number,
    votedFor: string | null,
    commitIndex: number,
  ): Promise<void> {
    if (this.walEngine) {
      await this.walEngine.appendMetadata({
        term,
        votedFor,
        commitIndex,
      });
    }
  }

  public async createSnapshot(
    lastIncludedIndex: number,
    lastIncludedTerm: number,
    snapshotDataOrFilePath: Buffer | string,
    stateData?: Record<string, unknown>,
    snapshotFilePath?: string,
  ): Promise<void> {
    // Determine if the third parameter is a Buffer (snapshotData) or a string (filePath)
    let data: Buffer;
    let filePath: string | undefined;

    if (Buffer.isBuffer(snapshotDataOrFilePath)) {
      // Third parameter is snapshotData (Buffer)
      data = snapshotDataOrFilePath;
      filePath = snapshotFilePath;
    } else {
      // Third parameter is filePath (string)
      data = Buffer.alloc(0); // Empty buffer since actual data is stored in the file
      filePath = snapshotDataOrFilePath;
      // In this case, stateData is not provided
    }

    if (this.walEngine) {
      // WAL stores metadata about the snapshot event, not the full data.
      const walSnapshot: WALSnapshot = {
        lastIncludedIndex,
        lastIncludedTerm,
        discardSuffix:
          this.getEntry(lastIncludedIndex)?.term !== lastIncludedTerm,
        data,
        ...(filePath && { filePath }), // Store path or identifier in WAL if provided
        ...(stateData && { stateData }), // Include state data if provided
      };

      await this.walEngine.appendSnapshot(walSnapshot);

      // Compacting the WAL after a snapshot metadata entry is crucial.
      // It allows old log segments, now covered by the snapshot, to be cleaned up.
      await this.walEngine.compact();
      this.logger.info("Snapshot metadata recorded in WAL and WAL compacted.", {
        lastIncludedIndex,
        lastIncludedTerm,
        filePath,
        nodeId: this.nodeId,
      });
    } else {
      this.logger.info(
        "Snapshot event occurred, but WAL is not enabled. No WAL record written.",
        {
          lastIncludedIndex,
          lastIncludedTerm,
          filePath,
        },
      );
    }
  }
}
