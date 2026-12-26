import type { ModuleRef } from "@nestjs/core";
import type { StateMachine } from "@usex/raft";
import {
  DistributedCacheService,
  type CacheOperation,
} from "./scenarios/distributed-cache/distributed-cache.service";

import {
  LockService,
  type LockOperation,
} from "./scenarios/lock-service/lock-service.service";

export class PlaygroundStateMachine implements StateMachine {
  constructor(private readonly modules: ModuleRef) {}

  // Scenario services depend on RaftService and are ready at application bootstrap.
  private get cache() {
    return this.modules.get(DistributedCacheService, { strict: false });
  }

  private get locks() {
    return this.modules.get(LockService, { strict: false });
  }

  async apply(command: unknown): Promise<void> {
    if (!command || typeof command !== "object" || !("type" in command)) return;
    if (!("timestamp" in command) || !Number.isFinite(command.timestamp))
      return;
    if (
      command.type === "CLEAR" ||
      ("key" in command &&
        typeof command.key === "string" &&
        ["SET", "DELETE", "EXPIRE"].includes(String(command.type)))
    )
      this.cache.applyOperation(command as CacheOperation);
    else if (
      "resource" in command &&
      typeof command.resource === "string" &&
      (command.type === "EXPIRE" ||
        ("owner" in command &&
          typeof command.owner === "string" &&
          ["ACQUIRE", "RELEASE", "RENEW"].includes(String(command.type))))
    )
      this.locks.applyOperation(command as LockOperation);
  }

  async getSnapshotData(): Promise<Buffer> {
    return Buffer.from(
      JSON.stringify({
        version: 1,
        cache: this.cache.snapshot(),
        locks: this.locks.snapshot(),
      }),
    );
  }

  async applySnapshot(data: Buffer): Promise<void> {
    const snapshot = JSON.parse(data.toString());
    if (snapshot?.version !== 1)
      throw new Error("Unsupported playground snapshot");
    this.cache.restore(snapshot.cache);
    this.locks.restore(snapshot.locks ?? []);
  }
}
