import assert from "node:assert/strict";
import { it } from "node:test";
import { simulate } from "@usex/raft-testing";
it("replays deterministic losses and catches invalid parameters", () => {
  const scenario = {
    seed: 42,
    steps: 120,
    loss: 3,
    maxDelay: 2,
    reverseTies: false,
  };
  const frames = simulate(scenario);
  assert.deepEqual(frames, simulate(scenario));
  assert.equal(frames.length, 120);
  assert.deepEqual(frames.at(-1).issues, []);
  assert.throws(() => simulate({ ...scenario, seed: -1 }));
});
