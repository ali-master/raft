import assert from "node:assert/strict";
import { createServer } from "node:http";
import { it } from "node:test";
import { Observatory, run } from "@usex/raft-cli";
it("limits commands to a local, explicitly confirmed Observatory", async () => {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.end(
      req.url === "/api/state" ? '{"clusterId":"test","nodes":[]}' : body,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = new Observatory(`http://127.0.0.1:${server.address().port}`);
    assert.equal((await run(client, ["status"])).clusterId, "test");
    assert.deepEqual(await run(client, ["transfer", "n1", "--confirm"]), {
      action: "transfer",
      nodeId: "n1",
    });
    await assert.rejects(run(client, ["snapshot"]));
    await assert.rejects(run(client, ["anything", "--confirm"]));
    assert.throws(() => new Observatory("http://example.org"));
  } finally {
    server.close();
  }
});
