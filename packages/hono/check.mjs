import assert from "node:assert/strict";
import { it } from "node:test";
import { raft } from "@usex/raft-hono";
import { Hono } from "hono";
it("injects the node on selected routes without owning its lifecycle", async () => {
  const app = new Hono();
  app.use("/inside/*", raft({ getNodeId: () => "n1" }));
  app.get("*", (c) => c.text(c.get("raft")?.getNodeId() ?? "none"));
  assert.equal(await (await app.request("/inside/id")).text(), "n1");
  assert.equal(await (await app.request("/id")).text(), "none");
});
