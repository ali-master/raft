import { Subject } from "rxjs";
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
  leaseId?: string;
  expiresAt?: number;
}

interface LeaseUpdate {
  id: string;
  renewUntil?: number;
  deadline?: number;
}
export interface KVQuota {
  prefix: string;
  maxKeys: number;
  maxBytes: number;
}
interface Transaction {
  quota?: KVQuota;
  lease?: LeaseUpdate;
  type: "TRANSACTION";
  id: string;
  changes: KVOperation[];
  expected?: string | number | null;
}
export function validChanges(changes: KVOperation[]) {
  return (
    Array.isArray(changes) &&
    changes.length > 0 &&
    changes.length <= 256 &&
    changes.every(
      (item) =>
        typeof item?.key === "string" &&
        item.key.length > 0 &&
        (item.leaseId === undefined ||
          (typeof item.leaseId === "string" &&
            item.leaseId.length > 0 &&
            item.expiresAt !== undefined)) &&
        (item.expiresAt === undefined ||
          (item.type === "SET" &&
            Number.isSafeInteger(item.expiresAt) &&
            item.expiresAt > 0)) &&
        (item.type === "SET"
          ? typeof item.value === "string"
          : item.type === "DELETE" && item.value === undefined),
    ) &&
    new Set(changes.map((item) => item.key)).size === changes.length
  );
}
export interface KVSnapshot {
  version: 1 | 2;
  revision?: number;
  versions?: Array<[string, Version[]]>;
  data: Record<string, string>;
  timestamp: number;
}

interface Version {
  leaseId?: string;
  expiresAt?: number;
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
        (entry.leaseId !== undefined &&
          (typeof entry.leaseId !== "string" ||
            !entry.leaseId ||
            entry.expiresAt === undefined)) ||
        (entry.expiresAt !== undefined &&
          (entry.value === null ||
            !Number.isSafeInteger(entry.expiresAt) ||
            entry.expiresAt < 1)) ||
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
  private readonly changes = new Subject<{
    revision: number;
    changes: Array<{ key: string; deleted: boolean }> | null;
  }>();
  readonly events = this.changes.asObservable();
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
  private readonly pending = new Map<string, (ok: boolean) => void>();
  async transact(
    changes: KVOperation[],
    submit: (command: string) => Promise<void>,
    expected?: string | number | null,
    lease?: LeaseUpdate,
    quota?: KVQuota,
  ) {
    const id = randomUUID();
    const receipt: { applied?: boolean; revision?: number } = {};
    this.pending.set(id, (ok) => {
      receipt.applied = ok;
      receipt.revision = this.revision;
    });
    try {
      await submit(
        JSON.stringify({
          type: "TRANSACTION",
          id,
          changes,
          expected,
          lease,
          quota,
        }),
      );
      if (receipt.applied === undefined)
        throw new Error("Missing transaction outcome");
      return { applied: receipt.applied, revision: receipt.revision! };
    } finally {
      this.pending.delete(id);
    }
  }
  private readonly deadlines = new Map<string, number>();
  private leaseChanges(lease: LeaseUpdate) {
    const changes: KVOperation[] = [];
    for (const [key, deadline] of this.deadlines) {
      const chain = this.history.get(key)!;
      const latest = chain[chain.length - 1]!;
      if (latest.leaseId !== lease.id || !lease.id) continue;
      if (lease.deadline !== undefined && deadline !== lease.deadline)
        return [];
      changes.push(
        lease.renewUntil
          ? {
              type: "SET",
              key,
              value: this.encryptionService.decrypt(latest.value!),
              expiresAt: lease.renewUntil,
              leaseId: lease.id,
            }
          : { type: "DELETE", key },
      );
    }
    return changes;
  }
  due(now: number) {
    const result: Array<{
      key: string;
      revision: number;
      lease?: LeaseUpdate;
    }> = [];
    const seen = new Set<string>();
    for (const [key, deadline] of this.deadlines) {
      if (deadline <= now) {
        const chain = this.history.get(key)!;
        const { leaseId, revision } = chain[chain.length - 1]!;
        if (leaseId) {
          if (seen.has(leaseId)) continue;
          seen.add(leaseId);
          result.push({ key, revision, lease: { id: leaseId, deadline } });
        } else result.push({ key, revision });
        if (result.length >= 64) break;
      }
    }
    return result;
  }
  private restoreDeadlines() {
    this.deadlines.clear();
    for (const [key, versions] of this.history) {
      const expires = versions[versions.length - 1]!.expiresAt;
      if (expires) this.deadlines.set(key, expires);
    }
  }
  private record(
    key: string,
    value: string | null,
    expiresAt?: number,
    leaseId?: string,
  ) {
    if (expiresAt) this.deadlines.set(key, expiresAt);
    else this.deadlines.delete(key);
    const chain = this.history.get(key) ?? [];
    chain.push({ revision: this.revision, value, expiresAt, leaseId });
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

  private fits(write: KVOperation, quota: KVQuota) {
    if (write.type === "DELETE") return true;
    const { prefix, maxKeys, maxBytes } = quota;
    if (!write.key.startsWith(prefix)) return false;
    let count = 1;
    let bytes =
      Buffer.byteLength(write.key.slice(prefix.length)) +
      Buffer.byteLength(this.encryptionService.decrypt(write.value!));
    for (const [key, versions] of this.history) {
      if (!key.startsWith(prefix) || key === write.key) continue;
      const stored = versions[versions.length - 1]!.value;
      if (stored === null) continue;
      count++;
      bytes +=
        Buffer.byteLength(key.slice(prefix.length)) +
        Buffer.byteLength(
          this.encryptionService.decrypt(
            this.encryptionService.decrypt(stored),
          ),
        );
    }
    return count <= maxKeys && bytes <= maxBytes;
  }
  async apply(command: string): Promise<void> {
    const operation: KVOperation | Transaction = JSON.parse(command);
    const transaction =
      operation.type === "TRANSACTION" ? operation : undefined;
    const changes = transaction?.lease
      ? this.leaseChanges(transaction.lease)
      : operation.type === "TRANSACTION"
        ? operation.changes
        : [operation];
    if (transaction?.lease && !changes.length) {
      this.pending.get(transaction.id)?.(false);
      return;
    }
    if (!validChanges(changes) || this.revision === Number.MAX_SAFE_INTEGER)
      throw new Error("Invalid KV mutation");
    if (
      transaction?.quota &&
      (changes.length !== 1 || !this.fits(changes[0]!, transaction.quota))
    ) {
      this.pending.get(transaction.id)?.(false);
      return;
    }
    if (transaction && transaction.expected !== undefined) {
      const expected = transaction.expected;
      const { value, modified } = this.at(changes[0]!.key, this.revision);
      const matches =
        typeof expected === "number"
          ? modified === expected
          : expected === null
            ? value === null
            : value !== null &&
              this.encryptionService.decrypt(value) ===
                this.encryptionService.decrypt(expected);
      if (!matches) {
        this.pending.get(transaction.id)?.(false);
        return;
      }
    }
    const rows = changes.map((item) => ({
      key: item.key,
      expiresAt: item.expiresAt,
      leaseId: item.leaseId,
      value:
        item.type === "SET"
          ? this.encryptionService.encrypt(item.value!)
          : null,
    }));
    const write = this.redis.multi();
    for (const row of rows) {
      if (row.value === null) write.hdel(this.dataKey, row.key);
      else write.hset(this.dataKey, row.key, row.value);
    }
    const replies = await write.exec();
    if (!replies || replies.some(([err]) => err))
      throw new Error("Redis rejected KV transaction");
    this.revision++;
    for (const { key, value, expiresAt, leaseId } of rows)
      this.record(key, value, expiresAt, leaseId);
    if (transaction) this.pending.get(transaction.id)?.(true);
    this.changes.next({
      revision: this.revision,
      changes: rows.map(({ key, value }) => ({ key, deleted: value === null })),
    });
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
      this.restoreDeadlines();
      this.revision = restore.revision;
      this.changes.next({ revision: this.revision, changes: null });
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
      this.restoreDeadlines();
      this.revision = restore.revision;
      this.changes.next({ revision: this.revision, changes: null });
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
    this.changes.complete();
    await this.redis.quit();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.cleanup();
  }
}
