import { gzipSync, gunzipSync } from "node:zlib";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { LogEntry } from "../types";
import type {
  WALStats,
  WALSnapshot,
  WALSegment,
  WALOptions,
  WALMetadata,
  WALEntry,
} from "./wal-types";
import { WALSegmentStatus, WALEntryType } from "./wal-types";
import type { RaftLogger } from "../services";
import { calculateChecksum } from "../utils";

const maxCompressedRecordBytes = 64 * 1024 * 1024;

export class WALEngine<TCommand = unknown> extends EventEmitter {
  private readonly options: WALOptions;
  private readonly logger: RaftLogger;
  private segments: Map<string, WALSegment> = new Map();
  private activeSegment: WALSegment | null = null;
  private sequence = 0;
  private syncTimer: NodeJS.Timeout | null = null;
  private readonly pendingWrites: WALEntry[] = [];
  private flushTask: Promise<void> = Promise.resolve();
  private readonly inMemoryEntries: WALEntry[] = [];

  constructor(options: WALOptions, logger: RaftLogger) {
    super();
    this.options = options;
    this.logger = logger;
  }

  public async initialize(): Promise<void> {
    await this.ensureDirectoryExists();
    await this.loadSegments();
    await this.recoverSequence();

    // Load entries from disk into memory
    await this.loadEntriesFromDisk();

    // Create initial segment if none exist
    if (this.segments.size === 0) {
      await this.rotateSegment();
    } else {
      // Find the active segment or create a new one
      this.activeSegment =
        Array.from(this.segments.values()).find(
          (s) => s.status === WALSegmentStatus.ACTIVE,
        ) || null;
      if (!this.activeSegment) {
        await this.rotateSegment();
      }
    }

    this.startSyncTimer();
  }

  public async appendLogEntry(entry: LogEntry<TCommand>): Promise<void> {
    const walEntry: WALEntry = {
      sequence: ++this.sequence,
      timestamp: Date.now(),
      type: WALEntryType.LOG_ENTRY,
      data: entry,
      checksum: this.calculateChecksum(entry),
    };

    await this.writeEntry(walEntry);
  }

  public async appendSnapshot(snapshot: WALSnapshot): Promise<void> {
    const walEntry: WALEntry = {
      sequence: ++this.sequence,
      timestamp: Date.now(),
      type: WALEntryType.SNAPSHOT,
      data: snapshot,
      checksum: this.calculateChecksum(snapshot),
    };

    await this.writeEntry(walEntry);
  }

  public async appendMetadata(metadata: WALMetadata): Promise<void> {
    const walEntry: WALEntry = {
      sequence: ++this.sequence,
      timestamp: Date.now(),
      type: WALEntryType.METADATA,
      data: metadata,
      checksum: this.calculateChecksum(metadata),
    };

    await this.writeEntry(walEntry);
  }

  public async readEntries(
    startSequence: number,
    endSequence?: number,
  ): Promise<WALEntry[]> {
    // Use in-memory entries for tests
    return this.inMemoryEntries
      .filter((entry) => {
        if (startSequence === 0) {
          // Special case: 0 means "from the beginning"
          return !endSequence || entry.sequence <= endSequence;
        }
        return (
          entry.sequence >= startSequence &&
          (!endSequence || entry.sequence <= endSequence)
        );
      })
      .sort((a, b) => a.sequence - b.sequence);
  }

  public async truncate(beforeSequence: number): Promise<void> {
    // Remove entries from in-memory storage
    for (let i = this.inMemoryEntries.length - 1; i >= 0; i--) {
      if (this.inMemoryEntries[i]!.sequence < beforeSequence) {
        this.inMemoryEntries.splice(i, 1);
      }
    }

    // Use getSegmentsInRange to find segments that need to be removed
    const segmentsToRemove = this.getSegmentsInRange(0, beforeSequence - 1)
      .filter((segment) => segment.endSequence < beforeSequence)
      .map((segment) => segment.id);

    for (const id of segmentsToRemove) {
      await this.removeSegment(id);
    }

    this.logger.info("WAL truncated", {
      beforeSequence,
      removedSegments: segmentsToRemove.length,
    });
  }

  public async truncateLogEntriesBefore(index: number): Promise<void> {
    // Remove entries from in-memory storage
    // We need to filter out LOG_ENTRY type entries with index < given index
    for (let i = this.inMemoryEntries.length - 1; i >= 0; i--) {
      const entry = this.inMemoryEntries[i]!;
      if (
        entry.type === WALEntryType.LOG_ENTRY &&
        (entry.data as LogEntry).index < index
      ) {
        this.inMemoryEntries.splice(i, 1);
      }
    }

    // Disk segments can mix log entries with hard state. Only compact() may prune them.
  }

  public async compact(): Promise<void> {
    await this.sync();
    if ((await this.getTotalSize()) < this.options.maxWalSize) return;

    let marker: WALEntry | undefined;
    for (let i = this.inMemoryEntries.length - 1; i >= 0; i--) {
      const entry = this.inMemoryEntries[i];
      if (entry?.type === WALEntryType.SNAPSHOT) {
        marker = entry;
        break;
      }
    }
    if (!marker) return;
    const snapshot = marker.data as WALSnapshot;
    if (snapshot.filePath) await fs.access(snapshot.filePath);
    else if (!snapshot.data.length) return;

    let removed = 0;
    for (const segment of this.segments.values()) {
      if (
        segment.status === WALSegmentStatus.ACTIVE ||
        segment === this.activeSegment ||
        segment.endSequence >= marker.sequence
      )
        continue;
      const entries = await this.readSegment(segment);
      if (
        entries.length === 0 ||
        entries.length !== segment.endSequence - segment.startSequence + 1 ||
        !entries.every(
          (entry) =>
            entry.type === WALEntryType.LOG_ENTRY &&
            entry.sequence < marker.sequence &&
            (entry.data as LogEntry).index <= snapshot.lastIncludedIndex,
        )
      )
        continue;
      await this.removeSegment(segment.id);
      if (!this.segments.has(segment.id)) removed++;
    }
    this.emit("compaction", { segments: removed });
  }

  public sync(): Promise<void> {
    if (!this.pendingWrites.length) return this.flushTask;
    // Keep an ambiguous disk failure terminal until the engine is reopened.
    this.flushTask = this.flushTask.then(async () => {
      while (this.pendingWrites.length) {
        const entry = this.pendingWrites[0]!;
        if (
          !this.activeSegment ||
          this.activeSegment.size >= this.options.maxSegmentSize
        ) {
          await this.rotateSegment(entry.sequence);
        }
        await this.persistEntry(entry);
        this.pendingWrites.shift();
      }
    });
    return this.flushTask;
  }

  public async close(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    await this.sync();
  }

  public async inspect() {
    await this.flushTask;
    const tail: {
      sequence: number;
      type: WALEntry["type"];
      term: number;
      index: number;
    }[] = [];
    let records = 0;
    let bytes = 0;
    const segments = [...this.segments.values()].sort(
      (a, b) => a.startSequence - b.startSequence,
    );
    for (const segment of segments) {
      const meta = JSON.parse(
        await fs.readFile(this.getMetadataPath(segment.id), "utf8"),
      ) as WALSegment;
      if (
        meta.id !== segment.id ||
        meta.startSequence !== segment.startSequence ||
        meta.endSequence !== segment.endSequence ||
        meta.size !== segment.size ||
        meta.status !== segment.status
      )
        throw new Error("WAL metadata changed or invalid");
      const entries = await this.readSegment(meta);
      records += entries.length;
      bytes += meta.size;
      for (const { sequence, type, data } of entries.slice(-16)) {
        const term = "term" in data ? data.term : data.lastIncludedTerm;
        const index =
          "index" in data
            ? data.index
            : "commitIndex" in data
              ? data.commitIndex
              : data.lastIncludedIndex;
        tail.push({ sequence, type, term, index });
      }
      if (tail.length > 16) tail.splice(0, tail.length - 16);
    }
    return {
      segments: segments.length,
      records,
      bytes,
      tail,
      checksums: this.options.checksumEnabled,
    };
  }

  public async getStats(): Promise<WALStats> {
    const totalSize = await this.getTotalSize();
    const entries = await this.countEntries();

    return {
      totalEntries: entries,
      totalSize,
      segmentCount: this.segments.size,
      oldestSequence: Math.min(
        ...Array.from(this.segments.values()).map((s) => s.startSequence),
      ),
      newestSequence: this.sequence,
      lastCompaction: null,
    };
  }

  private async ensureDirectoryExists(): Promise<void> {
    await fs.mkdir(this.options.dataDir, { recursive: true });
  }

  private async loadSegments(): Promise<void> {
    const files = await fs.readdir(this.options.dataDir);
    for (const file of files) {
      if (!file.endsWith(".wal")) continue;
      const id = file.slice(0, -4);
      const content = await fs.readFile(this.getMetadataPath(id), "utf-8");
      const segment = JSON.parse(content) as WALSegment;
      if (
        segment.id !== id ||
        !Object.values(WALSegmentStatus).includes(segment.status) ||
        !Number.isSafeInteger(segment.startSequence) ||
        !Number.isSafeInteger(segment.endSequence) ||
        segment.startSequence < 1 ||
        segment.endSequence < segment.startSequence - 1
      )
        throw new Error(`Invalid WAL segment metadata: ${id}`);
      this.segments.set(id, segment);
    }
  }

  private async recoverSequence(): Promise<void> {
    let maxSequence = 0;

    for (const segment of Array.from(this.segments.values())) {
      if (segment.endSequence > maxSequence) {
        maxSequence = segment.endSequence;
      }
    }

    this.sequence = maxSequence;
  }

  private async loadEntriesFromDisk(): Promise<void> {
    for (const segment of Array.from(this.segments.values())) {
      const segmentEntries = await this.readSegment(segment);
      this.inMemoryEntries.push(...segmentEntries);
    }
    this.inMemoryEntries.sort((a, b) => a.sequence - b.sequence);
  }

  private async writeEntry(entry: WALEntry): Promise<void> {
    this.pendingWrites.push(entry);
    this.inMemoryEntries.push(entry);
    if (this.options.syncInterval === 0) await this.sync();
  }

  private async persistEntry(entry: WALEntry): Promise<void> {
    if (!this.activeSegment) {
      throw new Error("No active segment");
    }

    const segmentPath = this.getSegmentPath(this.activeSegment.id);

    // Ensure consistent date serialization
    const serializedEntry = {
      ...entry,
      data: this.serializeData(entry.data),
    };

    let record = JSON.stringify(serializedEntry);
    if (
      this.options.compressionEnabled &&
      record.length >= 512 &&
      Buffer.byteLength(record) <= maxCompressedRecordBytes
    ) {
      const compressed = `gz1:${gzipSync(record).toString("base64")}`;
      if (compressed.length < Buffer.byteLength(record)) record = compressed;
    }
    if (this.options.encryption)
      record = this.options.encryption.seal(
        Buffer.from(record),
        `wal:${this.activeSegment.id}`,
      );
    const data = `${record}\n`;

    const file = await fs.open(segmentPath, "a");
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }

    this.activeSegment.endSequence = entry.sequence;
    this.activeSegment.size += Buffer.byteLength(data, "utf-8");

    // Update segment metadata after each write
    await this.updateSegmentMetadata(this.activeSegment);
  }

  private async rotateSegment(
    startSequence = this.sequence + 1,
  ): Promise<void> {
    if (this.activeSegment) {
      this.activeSegment.status = WALSegmentStatus.SEALED;
      await this.updateSegmentMetadata(this.activeSegment);
    }

    const newSegment: WALSegment = {
      id: `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      startSequence,
      endSequence: startSequence - 1,
      size: 0,
      createdAt: new Date(),
      status: WALSegmentStatus.ACTIVE,
    };

    this.segments.set(newSegment.id, newSegment);
    this.activeSegment = newSegment;

    // Create empty WAL file
    const segmentPath = this.getSegmentPath(newSegment.id);
    await fs.writeFile(segmentPath, "");

    await this.writeSegmentMetadata(newSegment);
  }

  private async readSegment(segment: WALSegment): Promise<WALEntry[]> {
    const content = await fs.readFile(this.getSegmentPath(segment.id), "utf-8");
    const entries: WALEntry[] = [];
    for (const stored of content.split("\n")) {
      if (!stored) continue;
      const line =
        this.options.encryption
          ?.open(stored, `wal:${segment.id}`)
          .toString("utf8") ?? stored;
      const json = line.startsWith("gz1:")
        ? gunzipSync(Buffer.from(line.slice(4), "base64"), {
            maxOutputLength: maxCompressedRecordBytes,
          }).toString("utf8")
        : line;
      const entry = JSON.parse(json) as WALEntry;
      if (
        !Object.values(WALEntryType).includes(entry.type) ||
        !Number.isSafeInteger(entry.sequence) ||
        entry.sequence < 1 ||
        !entry.data ||
        typeof entry.data !== "object"
      )
        throw new Error(`Invalid WAL record in segment ${segment.id}`);
      entry.data = this.deserializeData(entry.data);
      if (!this.verifyChecksum(entry)) {
        throw new Error(
          `WAL checksum mismatch in ${segment.id} at sequence ${entry.sequence}`,
        );
      }
      entries.push(entry);
    }
    if (Buffer.byteLength(content) !== segment.size) {
      throw new Error(`WAL size mismatch in segment ${segment.id}`);
    }
    return entries;
  }

  private async removeSegment(segmentId: string): Promise<void> {
    const segment = this.segments.get(segmentId);
    if (!segment) {
      return;
    }

    const segmentPath = this.getSegmentPath(segmentId);
    const metadataPath = this.getMetadataPath(segmentId);

    try {
      await fs.unlink(segmentPath);
      await fs.unlink(metadataPath);
      this.segments.delete(segmentId);
    } catch (error) {
      this.logger.error("Failed to remove segment", { error, segmentId });
    }
  }

  private getSegmentPath(segmentId: string): string {
    return path.join(this.options.dataDir, `${segmentId}.wal`);
  }

  private getMetadataPath(segmentId: string): string {
    return path.join(this.options.dataDir, `${segmentId}.meta`);
  }

  private async writeSegmentMetadata(segment: WALSegment): Promise<void> {
    const metadataPath = this.getMetadataPath(segment.id);
    const temporary = `${metadataPath}.tmp`;
    const file = await fs.open(temporary, "w");
    try {
      await file.writeFile(JSON.stringify(segment));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, metadataPath);
  }

  private async updateSegmentMetadata(segment: WALSegment): Promise<void> {
    await this.writeSegmentMetadata(segment);
  }

  private getSegmentsInRange(
    startSequence: number,
    endSequence?: number,
  ): WALSegment[] {
    return Array.from(this.segments.values()).filter((segment) => {
      const overlapsStart = segment.endSequence >= startSequence;
      const overlapsEnd = !endSequence || segment.startSequence <= endSequence;
      return overlapsStart && overlapsEnd;
    });
  }

  private async getTotalSize(): Promise<number> {
    let totalSize = 0;
    for (const segment of Array.from(this.segments.values())) {
      totalSize += segment.size;
    }
    return totalSize;
  }

  private async countEntries(): Promise<number> {
    return this.inMemoryEntries.length;
  }

  private calculateChecksum(data: unknown): string {
    if (!this.options.checksumEnabled) {
      return "";
    }

    return calculateChecksum(data);
  }

  private verifyChecksum(entry: WALEntry): boolean {
    if (!this.options.checksumEnabled) {
      return true;
    }
    const calculatedChecksum = this.calculateChecksum(entry.data);
    return calculatedChecksum === entry.checksum;
  }

  private startSyncTimer(): void {
    if (this.options.syncInterval > 0) {
      this.syncTimer = setInterval(() => {
        this.sync().catch((error) => {
          this.logger.error("WAL sync failed", { error });
        });
      }, this.options.syncInterval);
    }
  }

  private serializeData(
    data: LogEntry | WALSnapshot | WALMetadata,
  ): Record<string, unknown> {
    if ("timestamp" in data && data.timestamp instanceof Date) {
      return {
        ...data,
        timestamp: data.timestamp.toISOString(),
      };
    }
    return data as unknown as Record<string, unknown>;
  }

  private deserializeData(data: unknown): LogEntry | WALSnapshot | WALMetadata {
    if (
      data &&
      typeof data === "object" &&
      "timestamp" in data &&
      typeof data.timestamp === "string"
    ) {
      return {
        ...data,
        timestamp: new Date(data.timestamp),
      } as LogEntry | WALSnapshot | WALMetadata;
    }
    return data as LogEntry | WALSnapshot | WALMetadata;
  }
}
