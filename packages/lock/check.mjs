import assert from "node:assert/strict";
import { it } from "node:test";
import { CoordinationStateMachine, withLock } from "@usex/raft-lock";
it("serializes competing access and fences after failure", async () => {
  const machine = new CoordinationStateMachine();
  const node = { appendLog: async (value) => machine.apply(value) };
  const lock = (work) => withLock(node, machine, "ledger", 5000, work);
  let last;
  await assert.rejects(
    lock(async (token) => {
      last = token;
      await assert.rejects(
        lock(async () => assert.fail()),
        /unavailable/,
      );
      throw new Error("work failed");
    }),
    /work failed/,
  );
  assert.equal(await lock(async (token) => token > last), true);
  await assert.rejects(
    withLock(node, machine, "ledger", -2, async () => assert.fail()),
    /TTL/,
  );
});
