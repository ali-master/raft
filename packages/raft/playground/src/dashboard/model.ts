import type { DashboardState } from "./server";
import type { ObservatoryEvent } from "./journal";

export type DashboardNode = DashboardState["nodes"][number];
export type EventFamily = "consensus" | "replication" | "network" | "system";

export function eventFamily(event: ObservatoryEvent): EventFamily {
  if (
    event.type === "rpc" ||
    event.type.includes("heartbeat") ||
    event.type.includes("peer_")
  )
    return "network";
  if (/vote|election|leader|state_change/.test(event.type)) return "consensus";
  if (/log_|snapshot|configuration/.test(event.type)) return "replication";
  return "system";
}

export function isHeartbeat(event: ObservatoryEvent) {
  return (
    event.type === "heartbeat_received" ||
    (event.type === "rpc" && event.data.kind === "heartbeat")
  );
}

export function describeEvent(event: ObservatoryEvent) {
  const d = event.data;
  if (typeof d.message === "string") return d.message;
  switch (event.type) {
    case "rpc":
      return `${String(d.kind).replaceAll("_", " ")} → ${d.target} · ${d.phase}`;
    case "leader_elected":
      return `Elected leader for term ${d.term}`;
    case "state_change":
      return `Became ${String(d.state).toLowerCase()} · term ${d.term}`;
    case "log_replicated":
      return `Entry #${d.index} appended · awaiting commit`;
    case "log_applied":
      return `Entry #${d.index} committed & applied`;
    case "snapshot_created":
      return `Snapshot sealed through #${d.lastIncludedIndex}`;
    case "vote_granted":
      return `Vote received from ${d.voter} · term ${d.term}`;
    case "vote_denied":
      return `Vote declined by ${d.voter}`;
    case "node_started":
      return "Node joined the running cluster";
    case "node_stopped":
      return "Node stopped · voting membership retained";
    case "peer_discovered":
      return `Discovered ${d.peerId}`;
    case "peer_lost":
      return `Lost contact with ${d.peerId}`;
    default:
      return event.type.replaceAll("_", " ");
  }
}

export function quorumFor(nodes: DashboardNode[], blocked: string[]) {
  const leader = nodes
    .filter((node) => node.running && node.role === "leader")
    .sort((a, b) => b.term - a.term)[0];
  const reference = leader ?? nodes[0];
  const peers = reference?.configuration.newPeers ?? [];
  const weight = (id: string) =>
    reference?.weighted ? (reference.weights[id] ?? 1) : 1;
  const reachable = (id: string) =>
    nodes.some((node) => node.id === id && node.running) &&
    !!leader &&
    !blocked.includes(`${leader.id}->${id}`) &&
    !blocked.includes(`${id}->${leader.id}`);
  const group = (name: string, ids: string[]) => {
    const voters = ids.map((id) => ({
      id,
      weight: weight(id),
      reachable: reachable(id),
    }));
    const total = voters.reduce((sum, v) => sum + v.weight, 0);
    const available = voters.reduce(
      (sum, v) => sum + (v.reachable ? v.weight : 0),
      0,
    );
    return {
      name,
      voters,
      total,
      available,
      healthy: total > 0 && available > total / 2,
    };
  };
  const current = group("Current", peers);
  const old = reference?.configuration.oldPeers;
  const groups = old ? [current, group("Previous", old)] : [current];
  return {
    leader,
    groups,
    total: current.total,
    available: current.available,
    required: reference?.weighted
      ? `Over ${current.total / 2}`
      : Math.floor(current.total / 2) + 1,
    healthy: !!leader && groups.every((g) => g.healthy),
  };
}

export function voteResponses(
  events: ObservatoryEvent[],
  candidate: DashboardNode,
) {
  const replies = new Map<string, string>();
  for (const { nodeId, type, data } of events)
    if (
      nodeId === candidate.id &&
      data.term === candidate.term &&
      typeof data.voter === "string" &&
      (type === "vote_granted" || type === "vote_denied") &&
      !replies.has(data.voter)
    )
      replies.set(data.voter, type === "vote_granted" ? "granted" : "denied");
  return [...replies].map(([id, result]) => `${id} ${result}`).join(" · ");
}

export function positions(nodes: DashboardNode[]) {
  const dense = nodes.length > 8;
  return new Map(
    nodes.map((node, i) => {
      const angle = -Math.PI / 2 + (i * Math.PI * 2) / nodes.length;
      return [
        node.id,
        {
          x: 400 + Math.cos(angle) * (dense ? 300 : 215),
          y: 265 + Math.sin(angle) * (dense ? 205 : 178),
        },
      ];
    }),
  );
}

export function connectionPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  return `M ${from.x} ${from.y} Q ${(from.x + to.x) / 2 + (to.y - from.y) * 0.12} ${(from.y + to.y) / 2 - (to.x - from.x) * 0.12} ${to.x} ${to.y}`;
}

export function sampleHistory(history: DashboardState[], next: DashboardState) {
  const last = history.at(-1);
  if (!last || last.sessionId !== next.sessionId) return [next];
  if (next.time - last.time < 1000 && next.status === last.status)
    return history;
  return [...history.slice(-119), next];
}

export function inspectFrame(
  state: DashboardState,
  events: ObservatoryEvent[],
) {
  return {
    state: { ...state, controls: false },
    events: events.filter((event) => event.id <= state.totalEvents),
    packets: [],
  };
}

export function electionSteps(events: ObservatoryEvent[]) {
  return events
    .filter(
      (event) =>
        eventFamily(event) === "consensus" ||
        (event.type === "rpc" && /vote/.test(String(event.data.kind))),
    )
    .sort((a, b) => a.id - b.id);
}

export function logDiff(nodes: DashboardNode[]) {
  const indexes = new Set(
    nodes.flatMap((node) => node.log.map((entry) => entry.index)),
  );
  return [...indexes]
    .sort((a, b) => b - a)
    .map((index) => {
      const versions = new Set<string>();
      const cells = nodes.map((node) => {
        const entry = node.log.find((item) => item.index === index);
        if (!entry) {
          if (index > node.lastLogIndex) return "Behind";
          return index < node.firstLogIndex ? "Compacted" : "Outside window";
        }
        const version = `T${entry.term} · ${entry.type} · v${entry.variant}`;
        versions.add(version);
        return version;
      });
      return { index, cells, conflict: versions.size > 1 };
    });
}

export function safetyIssues(
  nodes: DashboardNode[],
  events: ObservatoryEvent[],
) {
  const issues = new Set<string>();
  const leaders = new Map<number, string>();
  const committed = new Map<number, string>();
  function elected(term: number, id: string) {
    const first = leaders.get(term);
    if (first && first !== id) issues.add(`Multiple leaders in term ${term}`);
    leaders.set(term, id);
  }
  for (const event of events)
    if (event.type === "leader_elected" && typeof event.data.term === "number")
      elected(event.data.term, event.nodeId);
  for (const node of nodes) {
    if (node.running && node.role === "leader") elected(node.term, node.id);
    if (
      node.lastApplied > node.commitIndex ||
      node.commitIndex > node.lastLogIndex
    )
      issues.add(`Invalid applied, commit or log index on ${node.id}`);
    for (const entry of node.log) {
      if (entry.index > node.commitIndex) continue;
      const version = [entry.term, entry.type, entry.variant].join("/");
      if (committed.has(entry.index) && committed.get(entry.index) !== version)
        issues.add(`Conflicting committed entries at #${entry.index}`);
      committed.set(entry.index, version);
    }
  }
  return [...issues];
}

export function linkStatus(
  events: ObservatoryEvent[],
  from: string,
  to: string,
  time: number,
) {
  const latest = events.find(
    (event) =>
      event.type === "rpc" &&
      event.nodeId === from &&
      event.data.target === to &&
      ["received", "failed", "blocked"].includes(String(event.data.phase)),
  );
  if (!latest || time - latest.time > 5000) return "No sample";
  if (latest.data.phase === "received") return `${latest.data.duration} ms`;
  return latest.data.phase === "blocked" ? "Blocked" : "Failed";
}

export function lagBand(lag?: number) {
  if (lag === undefined) return "bg-muted text-muted-foreground";
  if (lag === 0) return "bg-emerald-500/15 text-emerald-300";
  if (lag < 10) return "bg-amber-500/20 text-amber-300";
  return "bg-red-500/25 text-red-300";
}

export function snapshotRows(events: ObservatoryEvent[]) {
  const sizes = new Map<string, number>();
  return events
    .filter((e) => e.type === "snapshot_created")
    .sort((a, b) => a.id - b.id)
    .map(({ nodeId, id, data }) => {
      const size = Number(data.size);
      const previous = sizes.get(nodeId);
      sizes.set(nodeId, size);
      return {
        nodeId,
        id,
        index: Number(data.lastIncludedIndex),
        term: Number(data.lastIncludedTerm),
        size,
        delta: previous === undefined ? undefined : size - previous,
      };
    })
    .reverse();
}

export function incidentTimeline(events: ObservatoryEvent[]) {
  const important = events
    .filter((event) =>
      event.type === "rpc"
        ? ["failed", "blocked"].includes(String(event.data.phase))
        : /^(action|action_complete|node_started|node_stopped|leadership_lost|leader_elected|election_timeout|state_change|error|corruption_detected|rolling_restart|peer_lost|configuration_changed|snapshot_created)$/.test(
            event.type,
          ),
    )
    .sort((a, b) => a.id - b.id);
  const rows: { event: ObservatoryEvent; count: number; last: number }[] = [];
  for (const event of important) {
    const previous = rows.at(-1);
    if (
      event.type === "rpc" &&
      previous?.event.type === "rpc" &&
      previous.event.nodeId === event.nodeId &&
      previous.event.data.target === event.data.target &&
      previous.event.data.phase === event.data.phase &&
      previous.event.data.kind === event.data.kind &&
      event.time >= previous.last &&
      event.time - previous.last <= 1000
    ) {
      previous.count++;
      previous.last = event.time;
    } else rows.push({ event, count: 1, last: event.time });
  }
  return rows.slice(-100);
}

export function compareBenchmarks(a: string, b: string) {
  function parse(text: string) {
    const data = JSON.parse(text);
    if (
      !data ||
      typeof data.label !== "string" ||
      !data.label ||
      typeof data.workload !== "string" ||
      !data.workload ||
      !data.metrics ||
      typeof data.metrics !== "object" ||
      Array.isArray(data.metrics) ||
      Object.keys(data.metrics).length > 100 ||
      !Object.keys(data.metrics).length ||
      !Object.values(data.metrics).every(
        (value) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0,
      )
    )
      throw new Error("Invalid benchmark report");
    return data as {
      label: string;
      workload: string;
      metrics: Record<string, number>;
    };
  }
  const left = parse(a);
    const right = parse(b);
  const keys = Object.keys(left.metrics);
  if (
    left.workload !== right.workload ||
    keys.length !== Object.keys(right.metrics).length ||
    keys.some((k) => !Object.hasOwn(right.metrics, k))
  )
    throw new Error("Choose matching workloads and metrics");
  return {
    left: left.label,
    right: right.label,
    rows: keys.map((key) => {
      const before = left.metrics[key];
        const after = right.metrics[key];
      return {
        key,
        before,
        after,
        change: before === 0 ? null : ((after - before) * 100) / before,
      };
    }),
  };
}
