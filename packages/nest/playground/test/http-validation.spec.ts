import "reflect-metadata";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { expect, it } from "vitest";
import {
  AcquireLockDto,
  ReleaseLockDto,
  RenewLockDto,
} from "../src/scenarios/lock-service/lock-service.controller";
import { AddNodeDto } from "../src/cluster/cluster.controller";
import {
  CompleteTaskDto,
  CreateTaskDto,
  FailTaskDto,
  UpdateTaskStatusDto,
} from "../src/scenarios/task-queue/task-queue.controller";
import {
  CreateGameDto,
  JoinGameDto,
  UpdatePlayerDto,
  UpdateWorldDto,
} from "../src/scenarios/game-server/game-server.controller";
import {
  ForceAdaptationDto,
  UpdateAdaptiveConfigDto,
} from "../src/scenarios/adaptive-consensus/adaptive-consensus.controller";
import { SetCacheDto } from "../src/scenarios/distributed-cache/distributed-cache.controller";

const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const bodies = [
  [SetCacheDto, { value: "hello", ttl: 60 }, { value: "hello", ttl: 0 }],
  [AddNodeDto, { nodeId: "n", endpoint: "host:80" }, { nodeId: 1 }],
  [
    CreateTaskDto,
    { type: "send", payload: {}, priority: 0, maxRetries: 0 },
    { type: "send", payload: {}, priority: 4 },
  ],
  [
    UpdateTaskStatusDto,
    { workerId: "one", status: "PROCESSING" },
    { workerId: "one", status: "bad" },
  ],
  [CompleteTaskDto, { workerId: "one", result: false }, { workerId: "one" }],
  [
    FailTaskDto,
    { workerId: "one", error: "failed" },
    { workerId: "one", error: 4 },
  ],
  [
    AcquireLockDto,
    { owner: "one", ttl: 30, metadata: {} },
    { owner: "", ttl: 30 },
  ],
  [RenewLockDto, { owner: "one" }, { owner: "one", ttl: null }],
  [ReleaseLockDto, { owner: "one" }, {}],
  [
    CreateGameDto,
    { name: "test", maxPlayers: 3, settings: {} },
    { name: "test", maxPlayers: 0 },
  ],
  [JoinGameDto, { playerId: "p", playerName: "P" }, { playerId: "p" }],
  [
    UpdatePlayerDto,
    { position: { x: 1, y: 0 }, score: 2 },
    { position: { x: "a", y: 2 } },
  ],
  [UpdateWorldDto, { events: [], time: 1 }, { objects: "bad" }],
  [
    UpdateAdaptiveConfigDto,
    { enabled: false, learningRate: 0.2 },
    { learningRate: 2 },
  ],
  [
    ForceAdaptationDto,
    { reason: "manual", immediate: true },
    { immediate: "true" },
  ],
] as const;
for (const [metatype, body, invalid] of bodies) {
  it(`validates ${metatype.name} with the application whitelist`, async () => {
    const transform = (value: unknown) =>
      pipe.transform(value, { type: "body", metatype });
    expect(await transform({ ...body })).toMatchObject(body);
    await expect(transform({ ...invalid })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ ...body, extra: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
}
