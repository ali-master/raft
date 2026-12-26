import assert from "node:assert/strict";
import { it } from "node:test";
import { raft } from "@usex/raft-elysia";
import { Elysia } from "elysia";
it("shares the original node with Elysia handlers", async () => {
  const node = { getNodeId: () => "n1" };
  const app = new Elysia()
    .use(raft(node))
    .get("/id", (context) =>
      context.raft === node ? context.raft.getNodeId() : "wrong",
    );
  const res = await app.handle(new Request("http://localhost/id"));
  assert.equal(await res.text(), "n1");
});
