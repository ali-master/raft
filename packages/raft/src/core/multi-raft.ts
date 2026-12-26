import { join } from "node:path";
import Redis from "ioredis";
import type { StateMachine, RaftConfiguration } from "../types";
import { RaftConfigurationException } from "../exceptions";
import { RaftNode } from "./raft-node";

export class MultiRaft<T = unknown> {
  private readonly groups = new Map<string, RaftNode<T>>();
  private readonly storage: Redis;
  private closed = false;

  constructor(private readonly base: RaftConfiguration) {
    const { host, port, password, db } = base.redis;
    this.storage = new Redis({
      host,
      port,
      password,
      db: db ?? 0,
      lazyConnect: true,
    });
  }

  createGroup(
    id: string,
    machine: StateMachine<T>,
    peers = this.base.peers,
  ): RaftNode<T> {
    if (this.closed || typeof id !== "string" || !id || this.groups.has(id))
      throw new RaftConfigurationException(
        "Expected a unique group ID on an open MultiRaft instance",
      );
    const scope = Buffer.from(
      JSON.stringify([this.base.clusterId, id]),
    ).toString("base64url");
    const config: RaftConfiguration = {
      ...this.base,
      ...(peers ? { peers: [...peers] } : {}),
      clusterId: `group-${scope}`,
      network: { ...this.base.network },
      redis: {
        ...this.base.redis,
        keyPrefix: `${this.base.redis.keyPrefix ?? ""}group:${scope}:`,
      },
      persistence: {
        ...this.base.persistence,
        dataDir: join(this.base.persistence.dataDir, scope),
      },
    };
    const node = new RaftNode(config, machine, this.storage);
    this.groups.set(id, node);
    return node;
  }

  getGroup(id: string) {
    return this.groups.get(id);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await Promise.all([...this.groups.values()].map((node) => node.stop()));
    } finally {
      this.groups.clear();
      this.storage.disconnect();
    }
  }
}
