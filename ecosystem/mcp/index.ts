import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Observatory, Frame } from "@usex/raft-cli";
import { z } from "zod";

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
const reports = {
  raft_cluster_status: ({ clusterId, nodes }: Frame) => ({
    clusterId,
    nodes: nodes.map((n) => ({
      id: n.id,
      term: n.term,
      role: n.role,
      running: n.running,
      commit: n.commitIndex,
    })),
  }),
  raft_explain_election: ({ nodes }: Frame) => {
    const live = nodes.filter((n) => n.running);
    const term = Math.max(0, ...live.map((n) => n.term));
    const leaders = live
      .filter((n) => n.term === term && n.role === "leader")
      .map((n) => n.id);
    const candidates = live
      .filter((n) => n.role === "candidate")
      .map((n) => n.id);
    return {
      term,
      leaders,
      candidates,
      summary:
        leaders.length === 1
          ? "One visible leader in the highest observed term"
          : leaders.length
            ? "Multiple leaders in one term"
            : "No leader in the highest term. Check connectivity and voting quorum.",
    };
  },
  raft_compare_logs: ({ nodes }: Frame) => {
    const entries = new Map<number, Map<string, string>>();
    for (const n of nodes)
      for (const e of n.log) {
        const versions = entries.get(e.index) ?? new Map<string, string>();
        versions.set(n.id, [e.term, e.type, e.variant].join("/"));
        entries.set(e.index, versions);
      }
    return [...entries].map(([index, versions]) => ({
      index,
      versions: Object.fromEntries(versions),
      differs: new Set(versions.values()).size > 1,
    }));
  },
  raft_diagnose_replication: ({ nodes }: Frame) => {
    const max = Math.max(0, ...nodes.map((n) => n.commitIndex));
    return nodes.map((n) => ({
      id: n.id,
      running: n.running,
      behind: max - n.commitIndex,
      unapplied: n.commitIndex - n.lastApplied,
      uncommitted: n.lastLogIndex - n.commitIndex,
    }));
  },
  raft_analyze_performance: ({ traffic }: Frame) => ({
    ...traffic,
    failureRatio: traffic.messages ? traffic.failed / traffic.messages : 0,
  }),
};

export function createServer(
  client: Pick<Observatory, "status" | "action">,
  permissions: readonly string[] = [],
) {
  const server = new McpServer({ name: "raft", version: "0.0.0" });
  for (const [name, report] of Object.entries(reports))
    server.registerTool(
      name,
      {
        description: `Local Observatory sample. ${name.replaceAll("_", " ")}`,
        annotations: { readOnlyHint: true },
      },
      async () => result(report(await client.status())),
    );
  for (const [name, action] of [
    ["raft_transfer_leadership", "transfer"],
    ["raft_create_snapshot", "snapshot"],
    ["raft_simulate_failure", "fail-leader"],
  ] as const) {
    if (!permissions.includes(name)) continue;
    const inputSchema =
      action === "transfer"
        ? z.object({ nodeId: z.string().regex(/^[\w.-]{1,128}$/) })
        : z.object({});
    server.registerTool(
      name,
      {
        description: `Requests human approval for ${action} on the local playground`,
        inputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const id = "nodeId" in args ? String(args.nodeId) : undefined;
        const frame = await client.status();
        if (!frame.sessionId) throw new Error("Missing session");
        const reply = await server.server.elicitInput({
          mode: "form",
          message: `Approve ${action} ${id ?? ""} on ${frame.clusterId}?`,
          requestedSchema: {
            type: "object",
            properties: {
              approve: { type: "boolean", title: "Approve this operation" },
            },
            required: ["approve"],
          },
        });
        if (reply.action !== "accept" || reply.content?.approve !== true)
          throw new Error("Approval required");
        const current = await client.status();
        if (
          frame.sessionId !== current.sessionId ||
          frame.clusterId !== current.clusterId
        )
          throw new Error("Session changed");
        return result(await client.action(action, id));
      },
    );
  }
  return server;
}
