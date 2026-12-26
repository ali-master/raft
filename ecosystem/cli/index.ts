export interface Replica {
  id: string;
  role: string;
  running: boolean;
  term: number;
  commitIndex: number;
  lastApplied: number;
  lastLogIndex: number;
  log: Array<{ index: number; term: number; type: string; variant: number }>;
}
export interface Frame {
  clusterId: string;
  nodes: Replica[];
  sessionId: string;
  traffic: { messages: number; failed: number; rate: number; latency: number };
  metricsHistory: unknown;
}
export class Observatory {
  private readonly origin: string;
  constructor(url = "http://127.0.0.1:3210") {
    const base = new URL(url);
    if (
      base.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(base.hostname) ||
      base.username ||
      base.password ||
      base.pathname !== "/" ||
      base.search ||
      base.hash
    )
      throw new Error("Expected local Observatory origin");
    this.origin = base.origin;
  }
  private async request<T>(path: string, body?: object): Promise<T> {
    const res = await fetch(this.origin + path, {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      ...(body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (!res.ok) throw new Error(`Observatory HTTP ${res.status}`);
    return res.json() as Promise<T>;
  }
  async status(): Promise<Frame> {
    const data = await this.request<Frame>("/api/state");
    if (!Array.isArray(data?.nodes) || typeof data.clusterId !== "string")
      throw new Error("Invalid Observatory frame");
    return data;
  }
  action(
    action: "snapshot" | "transfer" | "fail-leader" | "heal" | "start" | "stop",
    nodeId?: string,
  ): Promise<unknown> {
    if (
      ![
        "snapshot",
        "transfer",
        "fail-leader",
        "heal",
        "start",
        "stop",
      ].includes(action) ||
      (["transfer", "start", "stop"].includes(action)
        ? !nodeId?.trim()
        : nodeId !== undefined)
    )
      throw new Error("Invalid action or target");
    return this.request("/api/action", { action, nodeId });
  }
}
export async function run(
  client: Observatory,
  args: string[],
): Promise<unknown> {
  const [command, ...rest] = args;
  if (command === "status" && !rest.length) return client.status();
  if (rest.pop() !== "--confirm" || rest.length > 1)
    throw new Error("Use status or ACTION [NODE] --confirm");
  return client.action(
    command as Parameters<Observatory["action"]>[0],
    rest[0],
  );
}
