import "reflect-metadata";
import { Test } from "@nestjs/testing";
import {
  SetMetadata,
  ServiceUnavailableException,
  Injectable,
} from "@nestjs/common";
import { vi, it, expect } from "vitest";
import { RequireQuorum, RaftState, RAFT_NODE, LeaderOnly } from "../src";

@Injectable()
class Work {
  count = 0;
  @LeaderOnly()
  @SetMetadata("tag", "work")
  execute(delta: number) {
    return (this.count += delta);
  }
}
it("injects the node, preserves Nest metadata and executes only on a running leader", async () => {
  const node = {
    getState: vi.fn(() => RaftState.FOLLOWER),
    isRunning: vi.fn(() => true),
  };
  const app = await Test.createTestingModule({
    providers: [Work, { provide: RAFT_NODE, useValue: node }],
  }).compile();
  try {
    const work = app.get(Work);
    expect(Reflect.getMetadata("tag", work.execute)).toBe("work");
    expect(() => work.execute(1)).toThrow(ServiceUnavailableException);
    node.getState.mockReturnValue(RaftState.LEADER);
    expect(work.execute(2)).toBe(2);
    node.isRunning.mockReturnValue(false);
    expect(() => work.execute(1)).toThrow(ServiceUnavailableException);
    expect(work.count).toBe(2);
    expect(() => new Work().execute(3)).toThrow("Missing Raft");
  } finally {
    await app.close();
  }
});
it("performs a fresh quorum check and rejects a term change before invocation", async () => {
  const effect = vi.fn();
  @Injectable()
  class Task {
    @RequireQuorum()
    @LeaderOnly()
    async run() {
      effect();
      return 5;
    }
  }
  let term = 1;
  const node = {
    getState: () => RaftState.LEADER,
    isRunning: () => true,
    getCurrentTerm: () => term,
    readIndex: vi.fn(async () => 4),
  };
  const app = await Test.createTestingModule({
    providers: [Task, { provide: RAFT_NODE, useValue: node }],
  }).compile();
  try {
    const task = app.get(Task);
    await expect(task.run()).resolves.toBe(5);
    node.readIndex.mockRejectedValueOnce(new Error("partition"));
    await expect(task.run()).rejects.toThrow("quorum");
    node.readIndex.mockImplementationOnce(async () => ++term);
    await expect(task.run()).rejects.toThrow("Leadership changed");
    expect(effect).toHaveBeenCalledTimes(1);
    expect(node.readIndex).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
  }
});
