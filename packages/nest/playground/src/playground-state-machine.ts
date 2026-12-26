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

import {
  TaskQueueService,
  type TaskOperation,
} from "./scenarios/task-queue/task-queue.service";

import {
  GameServerService,
  type GameOperation,
} from "./scenarios/game-server/game-server.service";

export class PlaygroundStateMachine implements StateMachine {
  constructor(private readonly modules: ModuleRef) {}

  // Scenario services depend on RaftService and are ready at application bootstrap.
  private get cache() {
    return this.modules.get(DistributedCacheService, { strict: false });
  }

  private get locks() {
    return this.modules.get(LockService, { strict: false });
  }

  private get queue() {
    return this.modules.get(TaskQueueService, { strict: false });
  }

  private get games() {
    return this.modules.get(GameServerService, { strict: false });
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
    else if (
      (command.type === "CREATE" && "task" in command) ||
      ("taskId" in command &&
        typeof command.taskId === "string" &&
        [
          "ASSIGN",
          "UPDATE_STATUS",
          "COMPLETE",
          "FAIL",
          "CANCEL",
          "CLEANUP",
        ].includes(String(command.type)))
    )
      this.queue.applyOperation(command as TaskOperation);
    else if (
      (command.type === "CREATE_GAME" && "game" in command) ||
      ("gameId" in command &&
        typeof command.gameId === "string" &&
        [
          "JOIN_GAME",
          "LEAVE_GAME",
          "START_GAME",
          "UPDATE_PLAYER",
          "UPDATE_WORLD",
          "FINISH_GAME",
          "DELETE_GAME",
        ].includes(String(command.type)))
    )
      this.games.applyOperation(command as GameOperation);
  }

  async getSnapshotData(): Promise<Buffer> {
    return Buffer.from(
      JSON.stringify({
        version: 1,
        cache: this.cache.snapshot(),
        locks: this.locks.snapshot(),
        tasks: this.queue.snapshot(),
        games: this.games.snapshot(),
      }),
    );
  }

  async applySnapshot(data: Buffer): Promise<void> {
    const snapshot = JSON.parse(data.toString());
    if (snapshot?.version !== 1)
      throw new Error("Unsupported playground snapshot");
    this.cache.restore(snapshot.cache);
    this.locks.restore(snapshot.locks ?? []);
    this.queue.restore(snapshot.tasks ?? []);
    this.games.restore(snapshot.games ?? []);
  }
}
