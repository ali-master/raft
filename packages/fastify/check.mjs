import assert from "node:assert/strict";
import { it } from "node:test";
import { raft } from "@usex/raft-fastify";
import Fastify from "fastify";
it("installs the node in its Fastify scope", async () => {
  const node = { getNodeId: () => "n1" };
  const app = Fastify();
  app.register(async (scope) => {
    await scope.register(raft(node));
    scope.get("/id", async () => scope.getDecorator("raft").getNodeId());
  });
  try {
    const res = await app.inject("/id");
    assert.equal(res.body, "n1");
    assert.equal(app.hasDecorator("raft"), false);
  } finally {
    await app.close();
  }
});
