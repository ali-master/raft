import assert from "node:assert/strict";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "@usex/raft-mcp";

it("exposes only reports by default and requires explicit client approval for each enabled action", async () => {
  const actions = [];
  const node = {
    id: "a",
    term: 2,
    role: "leader",
    running: true,
    commitIndex: 5,
    lastLogIndex: 5,
    lastApplied: 3,
    log: [{ index: 5, term: 2, variant: 1 }],
  };
  const api = {
    status: async () => ({
      clusterId: "orders",
      sessionId: "session",
      nodes: [node],
      traffic: { messages: 2, failed: 1 },
    }),
    action: async (name) => {
      actions.push(name);
      return { ok: true };
    },
  };
  for (const enabled of [false, true]) {
    const server = createServer(
      api,
      enabled
        ? [
            "raft_create_snapshot",
            "raft_transfer_leadership",
            "raft_simulate_failure",
          ]
        : [],
    );
    const client = new Client(
      { name: "test", version: "1" },
      { capabilities: { elicitation: { form: {} } } },
    );
    let approve = false;
    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { approve },
    }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const { tools } = await client.listTools();
      assert.equal(tools.length, enabled ? 8 : 5);
      for (const tool of tools.filter((t) => t.annotations.readOnlyHint)) {
        const response = await client.callTool({
          name: tool.name,
          arguments: {},
        });
        assert.ok(!response.isError);
        const value = JSON.parse(response.content[0].text);
        if (tool.name === "raft_diagnose_replication")
          assert.equal(value[0].unapplied, 2);
        if (tool.name === "raft_analyze_performance")
          assert.equal(value.failureRatio, 0.5);
      }
      const request = { name: "raft_create_snapshot", arguments: {} };
      assert.ok((await client.callTool(request)).isError);
      assert.equal(actions.length, 0);
      if (enabled) {
        approve = true;
        assert.ok(!(await client.callTool(request)).isError);
        assert.deepEqual(actions, ["snapshot"]);
      }
    } finally {
      await client.close();
      await server.close();
    }
  }
});
