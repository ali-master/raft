import assert from "node:assert/strict";
import { it } from "node:test";
import { RaftState } from "@usex/raft";
import { CoordinationStateMachine, schedule } from "@usex/raft-scheduler";
it("runs a slot once across retries and restores, suppresses stale leadership", async () => {
  const machine = new CoordinationStateMachine();
  let term = 1;
    let count = 0;
  const node = {
    appendLog: async (value) => machine.apply(value),
    getCurrentTerm: () => term,
    async readIndex() {},
  };
  const work = () => count++;
  await machine.runScheduled(node, "job", 1, work);
  const copy = new CoordinationStateMachine();
  await copy.applySnapshot(await machine.getSnapshotData());
  assert.equal(
    await copy.runScheduled(
      { ...node, appendLog: (value) => copy.apply(value) },
      "job",
      1,
      work,
    ),
    false,
  );
  await machine.runScheduled(
    {
      ...node,
      async readIndex() {
        term++;
      },
    },
    "job",
    2,
    work,
  );
  assert.equal(count, 1);
});
it(
  "dispatches a leader tick and stops the timer",
  { timeout: 5000 },
  async () => {
    const machine = new CoordinationStateMachine();
    const node = {
      isRunning: () => true,
      getState: () => RaftState.LEADER,
      appendLog: async (value) => machine.apply(value),
      getCurrentTerm: () => 1,
      async readIndex() {},
    };
    let stop;
    try {
      const slot = await new Promise((resolve, reject) => {
        stop = schedule(node, machine, {
          name: "every",
          expression: "* * * * * *",
          work: resolve,
          onError: reject,
        });
      });
      assert.equal(slot % 1000, 0);
    } finally {
      await stop?.();
    }
  },
);
