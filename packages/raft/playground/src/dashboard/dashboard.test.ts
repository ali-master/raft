import {
  voteResponses,
  snapshotRows,
  sampleHistory,
  safetyIssues,
  quorumFor,
  positions,
  logDiff,
  linkStatus,
  lagBand,
  inspectFrame,
  incidentTimeline,
  electionSteps,
  describeEvent,
  compareBenchmarks,
} from "./model";
import { stopPair, PlaygroundFaults, leaderPartition } from "./chaos";
import { throughput } from "../showcases/performance-tests";
import { simulate } from "./simulator";
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { HISTORY_LIMIT, EventJournal } from "./journal";
import { PlaygroundDashboard } from "./server";
import { ClusterManager } from "../utils/cluster-manager";
import type { DashboardNode } from "./model";
import { DashboardMetrics } from "./metrics";

const decoder = new TextDecoder();
async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value } = await reader.read();
  return decoder.decode(value);
}

function node(id: string, role = "follower", running = true): DashboardNode {
  return {
    id,
    role: role as DashboardNode["role"],
    running,
    term: 1,
    commitIndex: 2,
    lastApplied: 2,
    lastLogIndex: 2,
    firstLogIndex: 1,
    weight: 1,
    weighted: false,
    weights: {},
    peers: ["a", "b", "c"],
    configuration: { newPeers: ["a", "b", "c"] },
    value: 1,
    log: [],
    metrics: new DashboardMetrics().get(id),
    commandCapable: false,
  };
}

describe("SSE event journal", () => {
  test("keeps important transitions visible to late observers", async () => {
    const journal = new EventJournal();
    journal.publish("leader_elected", "a", { term: 1 });
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) journal.publish("rpc", "a");
    const reader = journal.connect(null, {}).getReader();
    await readFrame(reader);
    await readFrame(reader);
    expect(await readFrame(reader)).toContain("leader_elected");
    await reader.cancel();
  });
  test("replays only unseen events and closes disconnected readers", async () => {
    const journal = new EventJournal();
    journal.publish("state_change", "a", { state: "candidate" });
    journal.publish("leader_elected", "a", { term: 1 });
    const reader = journal.connect("1", { term: 1 }).getReader();
    expect(await readFrame(reader)).toContain("retry: 1200");
    expect(await readFrame(reader)).toContain("event: state");
    const frame = await readFrame(reader);
    expect(frame).toContain("id: 2");
    expect(frame).toContain("leader_elected");
    expect(frame).not.toContain("state_change");
    journal.publish("log_applied", "b", { index: 2 });
    journal.flush();
    expect(await readFrame(reader)).toContain("id: 3");
    await reader.cancel();
    expect(() => journal.broadcast("state", {})).not.toThrow();
    journal.close();
  });

  test("reports replay gaps after bounded retention and handles server restarts", async () => {
    const journal = new EventJournal();
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) journal.publish("rpc", "a");
    expect(journal.history).toHaveLength(HISTORY_LIMIT);
    const reader = journal.connect("1", {}).getReader();
    await readFrame(reader);
    await readFrame(reader);
    expect(await readFrame(reader)).toContain('"omitted":4');
    await reader.cancel();
    const restarted = new EventJournal();
    restarted.publish("ready", "new-session");
    const next = restarted.connect("999999", {}).getReader();
    await readFrame(next);
    await readFrame(next);
    expect(await readFrame(next)).toContain('"nodeId":"new-session"');
    await next.cancel();
  });

  test("bounds payloads and redacts sensitive keys without throwing into Raft", () => {
    const journal = new EventJournal();
    expect(
      journal.publish("log", "a", {
        token: "sensitive",
        nested: { password: "secret" },
      }).data,
    ).toEqual({ token: "[redacted]", nested: { password: "[redacted]" } });
    expect(
      journal.publish("log", "a", { content: "a".repeat(8000) }).data.truncated,
    ).toBe(true);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => journal.publish("log", "a", cycle)).not.toThrow();
  });

  test("disconnects slow observers instead of retaining unbounded queues", async () => {
    const journal = new EventJournal();
    const reader = journal.connect(null, {}).getReader();
    for (let i = 0; i < 400; i++) {
      journal.publish("log", "a", { value: "a".repeat(3900) });
      journal.flush();
    }
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    expect(bytes).toBeLessThan(1100000);
  });
});

describe("honest cluster presentation", () => {
  test("keeps twenty nodes apart and within the topology viewport", () => {
    const points = [
      ...positions(
        Array.from({ length: 20 }, (_, i) => node(`node-${i}`)),
      ).values(),
    ];
    expect(points).toHaveLength(20);
    const distances = points.flatMap((point, i) =>
      points
        .slice(i + 1)
        .map((other) => Math.hypot(point.x - other.x, point.y - other.y)),
    );
    expect(Math.min(...distances)).toBeGreaterThan(64);
    expect(
      points.every(({ x, y }) => x >= 70 && x <= 730 && y >= 50 && y <= 480),
    ).toBe(true);
  });

  test("does not report quorum for an isolated old leader or stopped members", () => {
    const nodes = [node("a", "leader"), node("b"), node("c")];
    expect(quorumFor(nodes, []).healthy).toBe(true);
    expect(quorumFor(nodes, ["a->b", "a->c"]).healthy).toBe(false);
    nodes[1]!.running = false;
    nodes[2]!.running = false;
    expect(quorumFor(nodes, []).healthy).toBe(false);
  });

  test("honors weighted and joint voting configurations", () => {
    const nodes = [
      node("a", "leader"),
      node("b"),
      node("c", "follower", false),
    ];
    nodes[0]!.weighted = true;
    nodes[0]!.weights = { c: 4 };
    expect(quorumFor(nodes, []).healthy).toBe(false);
    nodes[0]!.weighted = false;
    nodes[0]!.configuration.oldPeers = ["c", "d", "a"];
    expect(quorumFor(nodes, []).healthy).toBe(false);
  });

  test("distinguishes an appended log from an applied entry", () => {
    expect(
      describeEvent({
        id: 1,
        time: 0,
        nodeId: "a",
        type: "log_replicated",
        data: { index: 3 },
      }),
    ).toContain("awaiting commit");
    expect(
      describeEvent({
        id: 2,
        time: 0,
        nodeId: "a",
        type: "log_applied",
        data: { index: 3 },
      }),
    ).toContain("committed & applied");
  });
});

describe("native Bun dashboard HTTP boundary", () => {
  const manager = new ClusterManager("dashboard-http-test");
  const dashboard = new PlaygroundDashboard(
    manager,
    "dashboard-http-test",
    true,
  );
  let url: string;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/api/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  beforeAll(async () => {
    url = await dashboard.start({ port: 0, openBrowser: false });
    dashboard.ready = true;
  });
  afterAll(async () => {
    await dashboard.close();
  });

  test("bundles real React, Tailwind and shadcn assets with Bun", async () => {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const html = await response.text();
    expect(html).toContain("Raft Observatory");
    const script = html.match(/src="([^"]+\.js)"/)!;
    const js = await fetch(new URL(script[1]!, url)).then((result) =>
      result.text(),
    );
    expect(js).toContain("Consensus,");
    expect(js).toContain("Explore cluster");
    expect(js).toContain("Return to live");
    expect(js).not.toContain("node:http");
  });

  test("rejects cross-origin actions, DNS rebinding, and invalid input", async () => {
    expect(
      (await post({ action: "write" }, { Origin: "https://example.com" }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${url}/api/state`, { headers: { Host: "example.com" } }))
        .status,
    ).toBe(403);
    expect((await post({ action: "execute-shell" })).status).toBe(400);
    expect((await post({ action: "start", nodeId: "unknown" })).status).toBe(
      400,
    );
    expect(
      (await post({ action: "write", padding: "x".repeat(2000) })).status,
    ).toBe(413);
  });

  test("serializes controls and returns failed commands as errors", async () => {
    const original = manager.appendToLeader.bind(manager);
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    manager.appendToLeader = async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const first = post({ action: "write" });
    await entered;
    expect((await post({ action: "write" })).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    manager.appendToLeader = original;
    expect((await post({ action: "write" })).status).toBe(409);
    expect(dashboard.busy).toBe(false);
  });

  test("streams proper SSE headers and releases the connection on abort", async () => {
    const controller = new AbortController();
    const response = await fetch(`${url}/api/events`, {
      signal: controller.signal,
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    expect(await readFrame(reader)).toContain("event: state");
    controller.abort();
    await reader.cancel().catch(() => {});
  });
});

test("an observation-only showcase delivers its final SSE state before exiting", async () => {
  const serverPath = new URL("./server.ts", import.meta.url).pathname;
  const managerPath = new URL("../utils/cluster-manager.ts", import.meta.url)
    .pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
    import { PlaygroundDashboard } from ${JSON.stringify(serverPath)};
    import { ClusterManager } from ${JSON.stringify(managerPath)};
    const dashboard = new PlaygroundDashboard(new ClusterManager("final-frame-test"), "final-frame-test");
    await dashboard.start({ port: 0, openBrowser: false, keepAlive: true });
    for await (const _ of Bun.stdin.stream()) {
      await dashboard.complete();
      process.exit(0);
    }
  `,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const output = child.stdout.getReader();
    let startup = "";
    while (!startup.includes("http://127.0.0.1:")) {
      const chunk = await output.read();
      if (chunk.done) throw new Error("Dashboard exited before listening");
      startup += decoder.decode(chunk.value);
    }
    const url = startup.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
    expect((await fetch(`${url}/api/action`, { method: "POST" })).status).toBe(
      403,
    );
    const response = await fetch(`${url}/api/events`);
    const reader = response.body!.getReader();
    let stream = await readFrame(reader);
    child.stdin.write("finish\n");
    child.stdin.end();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        stream += decoder.decode(chunk.value);
      }
    } catch {
      // process.exit closes the HTTP socket after the final frame.
    }
    expect(await child.exited).toBe(0);
    expect(stream).toContain('"status":"complete"');
    expect(stream).toContain("session_complete");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}, 15000);

test("time travel samples bounded session frames and isolates history from later events", () => {
  const dash = new PlaygroundDashboard(new ClusterManager("frames"), "frames");
  const baseline = {
    ...dash.snapshot(),
    time: 0,
    controls: true,
    totalEvents: 1,
  };
  let frames = sampleHistory([], baseline);
  expect(sampleHistory(frames, { ...baseline, time: 999 })).toBe(frames);
  for (let time = 1000; time <= 130000; time += 1000)
    frames = sampleHistory(frames, { ...baseline, time });
  expect(frames).toHaveLength(120);
  const journal = new EventJournal();
  const first = journal.publish("node_started", "a");
  journal.publish("node_stopped", "a");
  const view = inspectFrame(frames[0]!, journal.history);
  expect(view.events).toEqual([first]);
  expect(view.state.controls).toBe(false);
  expect(baseline.controls).toBe(true);
  expect(
    sampleHistory(frames, { ...baseline, sessionId: crypto.randomUUID() }),
  ).toHaveLength(1);
});

test("election replay orders vote packets and transitions by sequence across terms", () => {
  const journal = new EventJournal();
  journal.publish("state_change", "a", { state: "candidate", term: 2 });
  journal.publish("rpc", "a", { kind: "heartbeat" });
  journal.publish("rpc", "a", { kind: "request_vote" });
  journal.publish("vote_granted", "a", { term: 2, voter: "b" });
  journal.publish("leader_elected", "a", { term: 2 });
  journal.publish("leadership_lost", "a", { term: 3 });
  const feed = journal.history.slice().reverse();
  expect(electionSteps(feed).map((step) => step.id)).toEqual([1, 3, 4, 5, 6]);
  expect(feed[0].id).toBe(6);
});

test("log diff separates payload conflicts, lag, compaction and unknown history", () => {
  const entry = {
    index: 2,
    term: 3,
    type: "APPLICATION" as DashboardNode["log"][number]["type"],
    variant: 1,
  };
  const a = { ...node("a"), log: [entry] };
  const b = { ...node("b"), log: [{ ...entry, variant: 2 }] };
  const rows = logDiff([
    a,
    b,
    { ...node("c"), lastLogIndex: 1 },
    { ...node("d"), firstLogIndex: 3 },
    node("e"),
  ]);
  expect(rows[0].conflict).toBe(true);
  expect(rows[0].cells.slice(2)).toEqual([
    "Behind",
    "Compacted",
    "Outside window",
  ]);
  expect(logDiff([a, a])[0].conflict).toBe(false);
});

test("Chaos Studio isolates the leader with a strict minority even for an even cluster", () => {
  expect(leaderPartition(["a", "b", "c", "d"], "c")).toEqual([
    ["c"],
    ["a", "b", "d"],
  ]);
  expect(leaderPartition(["a", "b", "c", "d", "e"], "c")[0]).toEqual([
    "c",
    "a",
  ]);
  expect(() => leaderPartition(["a", "b", "c"])).toThrow("leader");
  expect(() => leaderPartition(["a", "b"], "a")).toThrow("three");
});

test("stop pair awaits both stops and propagates partial failure", async () => {
  const stopped: string[] = [];
  await expect(
    stopPair(["a", "b", "c"], async (id) => {
      if (id === "a") throw new Error("busy");
      await Bun.sleep(5);
      stopped.push(id);
    }),
  ).rejects.toThrow("busy");
  expect(stopped).toEqual(["b"]);
  await expect(stopPair(["a"], async () => {})).rejects.toThrow("Two");
});

test("jitter is bounded and expires or clears early", () => {
  let now = 0;
  const faults = new PlaygroundFaults(
    () => now,
    () => 0.999,
  );
  expect(faults.delay()).toBe(0);
  faults.inject("jitter");
  expect(faults.delay()).toBe(250);
  now = 10000;
  expect(faults.delay()).toBe(0);
  faults.inject("jitter");
  faults.clear();
  expect(faults.delay()).toBe(0);
});

test("packet loss drops only sampled requests while active", () => {
  let random = 0.29;
  const faults = new PlaygroundFaults(
    () => 1,
    () => random,
  );
  expect(faults.drop()).toBe(false);
  faults.inject("loss");
  expect(faults.drop()).toBe(true);
  random = 0.3;
  expect(faults.drop()).toBe(false);
  faults.inject("jitter");
  expect(faults.drop()).toBe(false);
});

test("a full simulated disk rejects application writes before reaching the WAL", async () => {
  const faults = new PlaygroundFaults();
  const writes: string[] = [];
  const wal = {
    async appendLogEntry(entry: { commandType: string }) {
      writes.push(entry.commandType);
    },
  };
  faults.wrapWal(wal);
  faults.inject("full");
  await expect(
    wal.appendLogEntry({ commandType: "APPLICATION" }),
  ).rejects.toThrow("ENOSPC");
  await wal.appendLogEntry({ commandType: "NO_OP" });
  faults.clear();
  await wal.appendLogEntry({ commandType: "APPLICATION" });
  expect(writes).toEqual(["NO_OP", "APPLICATION"]);
});

test("slow disk delays application persistence and preserves the payload", async () => {
  const faults = new PlaygroundFaults();
  const writes: string[] = [];
  const wal = {
    async appendLogEntry(entry: { commandType: string }) {
      writes.push(entry.commandType);
    },
  };
  faults.wrapWal(wal);
  faults.inject("slow");
  const started = performance.now();
  const write = wal.appendLogEntry({ commandType: "APPLICATION" });
  expect(writes).toEqual([]);
  await write;
  expect(performance.now() - started).toBeGreaterThanOrEqual(140);
  expect(writes).toEqual(["APPLICATION"]);
});

test("Redis outage auto-recovers and leaves shutdown available", () => {
  let now = 0;
  const faults = new PlaygroundFaults(() => now);
  faults.inject("redis");
  expect(faults.rejectRedis("lpush")).toBe(true);
  expect(faults.rejectRedis("set")).toBe(true);
  expect(faults.rejectRedis("quit")).toBe(false);
  now = 10000;
  expect(faults.rejectRedis("get")).toBe(false);
});

test("safety checks distinguish divergent uncommitted tails from conflicts", () => {
  const a = node("a", "leader");
  const b = node("b", "leader");
  a.log = [
    {
      index: 2,
      term: 1,
      type: "APPLICATION" as DashboardNode["log"][number]["type"],
      variant: 1,
    },
  ];
  b.log = [{ ...a.log[0], variant: 2 }];
  expect(safetyIssues([a, b], [])).toHaveLength(2);
  b.term = 2;
  b.lastApplied = b.commitIndex = 1;
  expect(safetyIssues([a, b], [])).toEqual([]);
  const journal = new EventJournal();
  journal.publish("leader_elected", "c", { term: 1 });
  b.lastApplied = 2;
  expect(safetyIssues([a, b], journal.history)).toHaveLength(2);
});

test("topology separates RPC directions, failures and stale timing", () => {
  const journal = new EventJournal();
  const first = journal.publish("rpc", "a", {
    target: "b",
    phase: "received",
    duration: 2,
  });
  journal.publish("rpc", "b", { target: "a", phase: "failed" });
  journal.publish("rpc", "a", { target: "b", phase: "sent" });
  const events = journal.history.slice().reverse();
  expect(linkStatus(events, "a", "b", first.time)).toBe("2 ms");
  expect(linkStatus(events, "b", "a", first.time)).toBe("Failed");
  expect(linkStatus(events, "a", "b", first.time + 5001)).toBe("No sample");
});

test("visualizer counts missing weighted voters and filters duplicate and old votes", () => {
  const leader = {
    ...node("a", "leader"),
    weighted: true,
    weights: { a: 0.6, b: 0.4, c: 0.2 },
  };
  const q = quorumFor([leader], []);
  expect(q.healthy).toBe(false);
  expect(q.groups[0].voters).toHaveLength(3);
  const journal = new EventJournal();
  journal.publish("vote_granted", "a", { term: 0, voter: "c" });
  journal.publish("vote_denied", "a", { term: 1, voter: "b" });
  journal.publish("vote_granted", "a", { term: 1, voter: "b" });
  expect(voteResponses(journal.history.slice().reverse(), leader)).toBe(
    "b granted",
  );
});

test("heatmap distinguishes absent data and real lag bands", () => {
  expect(new Set([undefined, 0, 1, 10].map(lagBand)).size).toBe(4);
  expect(lagBand(1)).toBe(lagBand(9));
  const metrics = new DashboardMetrics();
  metrics.sample(
    [node("a"), { ...node("b"), lastApplied: 0 }],
    Date.now() + 2000,
  );
  expect(metrics.history.at(-1)?.nodes.b.lag).toBe(2);
});

test("snapshot explorer compares consecutive snapshots per node", () => {
  const j = new EventJournal();
  for (const [nodeId, size] of [
    ["a", 100],
    ["b", 40],
    ["a", 90],
  ] as const)
    j.publish("snapshot_created", nodeId, {
      size,
      lastIncludedTerm: 1,
      lastIncludedIndex: size,
    });
  expect(snapshotRows(j.history).map((r) => r.delta)).toEqual([
    -10,
    undefined,
    undefined,
  ]);
});

test("timeline groups adjacent failed sends without masking an election", () => {
  const j = new EventJournal();
  const packet = () =>
    j.publish("rpc", "a", { target: "b", kind: "heartbeat", phase: "failed" });
  packet();
  packet();
  j.publish("leader_elected", "c", { term: 2 });
  j.publish("metrics_updated", "a");
  packet();
  expect(
    incidentTimeline(j.history.slice().reverse()).map((row) => [
      row.event.id,
      row.count,
    ]),
  ).toEqual([
    [1, 2],
    [3, 1],
    [5, 1],
  ]);
});

test("cluster panel queries only configured loopback dashboards and isolates bad responses", async () => {
  const original = process.env.RAFT_DASHBOARD_PEERS;
  const a = new PlaygroundDashboard(new ClusterManager("one"), "one", true);
  const b = new PlaygroundDashboard(new ClusterManager("two"), "two", true);
  const invalid = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ secret: "omit" }),
  });
  try {
    process.env.RAFT_DASHBOARD_PEERS = "https://example.com";
    await expect(a.start({ port: 0, openBrowser: false })).rejects.toThrow(
      "PEERS",
    );
    delete process.env.RAFT_DASHBOARD_PEERS;
    await b.start({ port: 0, openBrowser: false });
    process.env.RAFT_DASHBOARD_PEERS = `${new URL(b.url).port},${invalid.port}`;
    await a.start({ port: 0, openBrowser: false });
    const rows = (await (
      await fetch(`${a.url}/api/clusters?port=1`)
    ).json()) as { clusterId?: string; status: string }[];
    expect(rows.map((r) => r.clusterId ?? r.status)).toEqual([
      "one",
      "two",
      "Unavailable",
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret");
  } finally {
    if (original === undefined) delete process.env.RAFT_DASHBOARD_PEERS;
    else process.env.RAFT_DASHBOARD_PEERS = original;
    await Promise.all([a.close(), b.close(), invalid.stop(true)]);
  }
});

test("compares compatible benchmarks locally and rejects misleading inputs", () => {
  const file = (value: unknown, workload = "w") =>
    JSON.stringify({
      workload,
      label: "v",
      metrics: { ops: value, failures: 0 },
    });
  const diff = compareBenchmarks(file(10), file(12));
  expect(diff.rows.map((row) => row.change)).toEqual([20, null]);
  expect(() => compareBenchmarks(file(10), file(12, "other"))).toThrow(
    "matching",
  );
  expect(() => compareBenchmarks(file("10"), file(12))).toThrow("Invalid");
});

test("throughput excludes unsuccessful writes", () => {
  expect(throughput(10, 6, 500)).toEqual({ opsPerSec: 12, failures: 4 });
  expect(throughput(10, 0, 0)).toEqual({ opsPerSec: 0, failures: 10 });
});

test("virtual elections replay deterministically and respect scheduling controls", () => {
  const input = {
    seed: 42,
    steps: 120,
    maxDelay: 2,
    loss: 0,
    reverseTies: false,
  };
  const frames = simulate(input);
  expect(simulate(input)).toEqual(frames);
  expect(simulate({ ...input, reverseTies: true })).not.toEqual(frames);
  expect(frames.at(-1)?.nodes.some((n) => n.commit > 0)).toBe(true);
  expect(
    simulate({ ...input, loss: 100 }).every((f) =>
      f.nodes.every((n) => n.commit === 0),
    ),
  ).toBe(true);
  expect(() => simulate({ ...input, steps: 501 })).toThrow();
});

test("seeded fault sweep checks elections and committed prefixes across 2000 scenarios", () => {
  for (let seed = 0; seed < 2000; seed++) {
    const options = {
      seed,
      steps: 100,
      maxDelay: 1 + (seed % 6),
      loss: seed % 31,
      reverseTies: seed % 2 === 0,
    };
    const result = simulate(options).at(-1)!;
    if (result.issues.length)
      throw new Error(JSON.stringify({ options, issues: result.issues }));
  }
});
