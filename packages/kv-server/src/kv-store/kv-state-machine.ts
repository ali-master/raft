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
  version: 1;
  data: Record<string, string>;
  timestamp: number;
}

@Injectable()
export class KVStateMachine implements StateMachine, OnApplicationShutdown {
  private readonly redis: Redis;
  private readonly dataKey: string;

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

    switch (operation.type) {
      case "SET": {
        if (!operation.value) {
          throw new Error("Value is required for SET operation");
        }
        const encryptedValue = this.encryptionService.encrypt(operation.value);
        await this.redis.hset(this.dataKey, operation.key, encryptedValue);
        break;
      }

      case "DELETE":
        await this.redis.hdel(this.dataKey, operation.key);
        break;

      default:
        throw new Error(`Unknown operation type: ${operation.type}`);
    }
  }

  async getSnapshotData(): Promise<Buffer> {
    const snapshot: KVSnapshot = {
      version: 1,
      data: await this.redis.hgetall(this.dataKey),
      timestamp: Date.now(),
    };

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
      (snapshot.version !== 1 &&
        (snapshot.version !== undefined || entries.length)) ||
      entries.some(([, value]) => typeof value !== "string" || !value)
    ) {
      throw new Error("Invalid or unscoped KV snapshot");
    }
    if (!entries.length) {
      await this.redis.del(this.dataKey);
      return;
    }
    // A failed insertion must leave the previous hash intact.
    const staging = `${this.dataKey}:restore:${randomUUID()}`;
    try {
      for (let i = 0; i < entries.length; i += 512) {
        await this.redis.hset(staging, ...entries.slice(i, i + 512).flat());
      }
      await this.redis.rename(staging, this.dataKey);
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
