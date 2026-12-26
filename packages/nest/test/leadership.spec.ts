import "reflect-metadata";
import { EventEmitter } from "node:events";
import { Test } from "@nestjs/testing";
import { DiscoveryService } from "@nestjs/core";
import { vi, it, expect } from "vitest";
import {
  RaftState,
  RaftEventType,
  RAFT_EVENT_BUS,
  OnLeadershipLost,
  OnLeadershipAcquired,
} from "../src";
import { raftEventHandlerProvider } from "../src/providers";

async function setup(instance: object) {
  const bus = new EventEmitter();
  const app = await Test.createTestingModule({
    providers: [
      raftEventHandlerProvider,
      { provide: RAFT_EVENT_BUS, useValue: bus },
      {
        provide: DiscoveryService,
        useValue: {
          getProviders: () => [{ instance }],
          getControllers: () => [{ instance }],
        },
      },
    ],
  }).compile();
  await app.init();
  const emit = (type: RaftEventType, data = {}) =>
    bus.emit("raftEvent", { type, nodeId: "a", data });
  return { emit, app };
}
it("reports leadership once through discovery and detaches on teardown", async () => {
  const acquired = vi.fn();
  class Jobs {
    @OnLeadershipAcquired()
    start(event: unknown) {
      acquired(event);
    }
  }
  const { emit, app } = await setup(new Jobs());
  try {
    emit(RaftEventType.STATE_CHANGE, { state: RaftState.FOLLOWER });
    emit(RaftEventType.LEADER_ELECTED, { leaderId: "a", term: 2 });
    emit(RaftEventType.STATE_CHANGE, { state: RaftState.LEADER });
    expect(acquired).toHaveBeenCalledWith(
      expect.objectContaining({ data: { leaderId: "a", term: 2 } }),
    );
  } finally {
    await app.close();
  }
  emit(RaftEventType.LEADER_ELECTED, { leaderId: "a", term: 3 });
  expect(acquired).toHaveBeenCalledTimes(1);
});

it("only reports an actual transition out of leadership", async () => {
  const lost = vi.fn();
  class Jobs {
    @OnLeadershipLost()
    stop(event: unknown) {
      lost(event);
    }
  }
  const { emit, app } = await setup(new Jobs());
  try {
    emit(RaftEventType.STATE_CHANGE, { state: RaftState.FOLLOWER });
    emit(RaftEventType.LEADERSHIP_LOST, { term: 3, reason: "demotion" });
    emit(RaftEventType.NODE_STOPPED);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith(
      expect.objectContaining({ data: { term: 3, reason: "demotion" } }),
    );
  } finally {
    await app.close();
  }
});
