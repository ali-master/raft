import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { OnApplicationShutdown } from "@nestjs/common";
import type { StateMachine } from "@usex/raft";
import type { EncryptionService } from "../encryption/encryption.service";
import type { RedisConfig } from "../shared";
import { RedisConfigFactory } from "../shared";
import type { Redis } from "ioredis";

export interface KVOperation {
  type: "SET" | "DELETE";
  key: string;
  value?: string;
}

export interface KVSnapshot {
  version: 1 | 2;
  revision?: number;
  versions?: Array<[string, Version[]]>;
  data: Record<string, string>;
  timestamp: number;
}

interface Version {
  revision: number;
  value: string | null;
}
function restoreHistory(snapshot: KVSnapshot) {
  const history = new Map<string, Version[]>();
  if (snapshot.version !== 2) {
    for (const [key, value] of Object.entries(snapshot.data))
      history.set(key, [{ revision: 0, value }]);
    return { history, revision: 0 };
  }
  const revision = snapshot.revision;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !Array.isArray(snapshot.versions)
  )
    throw new Error("Invalid MVCC metadata");
  for (const [key, versions] of snapshot.versions) {
    if (
      typeof key !== "string" ||
      history.has(key) ||
      !Array.isArray(versions) ||
      !versions.length
    )
      throw new Error("Invalid version chain");
    let previous = -1;
    for (const entry of versions) {
      if (
        !Number.isSafeInteger(entry?.revision) ||
        entry.revision <= previous ||
        entry.revision > revision ||
        (entry.value !== null &&
          (typeof entry.value !== "string" || !entry.value))
      )
        throw new Error("Invalid MVCC version");
      previous = entry.revision;
    }
    const current =
      Object.getOwnPropertyDescriptor(snapshot.data, key)?.value ?? null;
    if (versions[versions.length - 1]!.value !== current)
      throw new Error("Inconsistent MVCC snapshot");
    history.set(key, versions);
  }
  if (Object.keys(snapshot.data).some((key) => !history.has(key)))
    throw new Error("Missing version chain");
  return { history, revision };
}

@Injectable()
export class KVStateMachine implements StateMachine, OnApplicationShutdown {
  private readonly redis: Redis;
  private readonly dataKey: string;
  private history = new Map<string, Version[]>();
  private revision = 0;

  getRevision() {
    return this.revision;
  }
  at(key: string, revision: number) {
    if (
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      revision > this.revision
    )
      throw new RangeError("Revision outside applied history");
    const entries = this.history.get(key) ?? [];
    let low = 0;
      let high = entries.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (entries[mid]!.revision <= revision) low = mid + 1;
      else high = mid;
    }
    const entry = entries[low - 1];
    return {
      revision,
      modified: entry?.revision ?? null,
      value: entry?.value ? this.encryptionService.decrypt(entry.value) : null,
    };
  }
  getVersions(key: string) {
    return (this.history.get(key) ?? []).map(({ revision, value }) => ({
      revision,
      deleted: value === null,
    }));
  }
  private record(key: string, value: string | null) {
    const chain = this.history.get(key) ?? [];
    chain.push({ revision: ++this.revision, value });
    this.history.set(key, chain);
  }

  constructor(
    private readonly encryptionService: EncryptionService,
    redisConfig: RedisConfig,
  ) {
    this.dataKey = `${redisConfig.keyPrefix ?? "kv:"}data`;
    this.redis = RedisConfigFactory.createRedisInstance(redisConfig);
  }

  async ping(): Promise<void> {
    if ((await this.redis.ping()) !== "PONG")
      throw new Error("Redis health check failed");
  }

  async apply(command: any): Promise<void> {
    const operation: KVOperation = JSON.parse(command);

    if (
      typeof operation.key !== "string" ||
      this.revision === Number.MAX_SAFE_INTEGER
    )
      throw new Error("Invalid KV mutation");
    switch (operation.type) {
      case "SET": {
        if (!operation.value) {
          throw new Error("Value is required for SET operation");
        }
        const encryptedValue = this.encryptionService.encrypt(operation.value);
        await this.redis.hset(this.dataKey, operation.key, encryptedValue);
        this.record(operation.key, encryptedValue);
        break;
      }

      case "DELETE":
        await this.redis.hdel(this.dataKey, operation.key);
        this.record(operation.key, null);
        break;

      default:
        throw new Error(`Unknown operation type: ${operation.type}`);
    }
  }

  async getSnapshotData(): Promise<Buffer> {
    const snapshot: KVSnapshot = {
      version: 2,
      revision: this.revision,
      versions: [...this.history],
      data: await this.redis.hgetall(this.dataKey),
      timestamp: Date.now(),
    };

    restoreHistory(snapshot);
    return Buffer.from(JSON.stringify(snapshot));
  }

  async applySnapshot(data: Buffer): Promise<void> {
    const snapshot: KVSnapshot = JSON.parse(data.toString());

    if (
      !snapshot?.data ||
      typeof snapshot.data !== "object" ||
      Array.isArray(snapshot.data) ||
      !Number.isSafeInteger(snapshot.timestamp) ||
      snapshot.timestamp < 0
    ) {
      throw new Error("Invalid KV snapshot");
    }
    const entries = Object.entries(snapshot.data);
    if (
      (snapshot.version !== 2 &&
        snapshot.version !== 1 &&
        (snapshot.version !== undefined || entries.length)) ||
      entries.some(([, value]) => typeof value !== "string" || !value)
    ) {
      throw new Error("Invalid or unscoped KV snapshot");
    }
    const restore = restoreHistory(snapshot);
    if (!entries.length) {
      await this.redis.del(this.dataKey);
      this.history = restore.history;
      this.revision = restore.revision;
      return;
    }
    // A failed insertion must leave the previous hash intact.
    const staging = `${this.dataKey}:restore:${randomUUID()}`;
    try {
      for (let i = 0; i < entries.length; i += 512) {
        await this.redis.hset(staging, ...entries.slice(i, i + 512).flat());
      }
      await this.redis.rename(staging, this.dataKey);
      this.history = restore.history;
      this.revision = restore.revision;
    } catch (error) {
      await this.redis.del(staging);
      throw error;
    }
  }

  async getValue(key: string): Promise<string | null> {
    const encryptedValue = await this.redis.hget(this.dataKey, key);
    if (!encryptedValue) return null;
    return this.encryptionService.decrypt(encryptedValue);
  }

  async listKeys(): Promise<string[]> {
    return this.redis.hkeys(this.dataKey);
  }

  async cleanup(): Promise<void> {
    await this.redis.quit();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.cleanup();
  }
}
