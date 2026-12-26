import "reflect-metadata";
import { Test } from "@nestjs/testing";
import {
  SetMetadata,
  ServiceUnavailableException,
  Injectable,
} from "@nestjs/common";
import { vi, it, expect } from "vitest";
import { RaftState, RAFT_NODE, LeaderOnly } from "../src";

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
