import { serve, build } from "bun";
import type { Server, BuildArtifact } from "bun";
import tailwind from "bun-plugin-tailwind";
import { verifySnapshot } from "@usex/raft";
import type { RaftEvent } from "@usex/raft";
import type { NodeInfo, ClusterManager } from "../utils/cluster-manager";
import { CounterStateMachine } from "../state-machines/counter-state-machine";
import { playgroundTelemetry } from "./telemetry";
import type { PlaygroundMessage } from "./telemetry";
import { HISTORY_LIMIT, EventJournal } from "./journal";
import {
  ObservatoryStateMachine,
  CommandCenter,
  COMMAND_PAYLOAD_BYTES,
} from "./commands";
import type { CommandOperation } from "./commands";
import { DashboardMetrics } from "./metrics";

import { stopPair, scenarios, leaderPartition } from "./chaos";

export class PlaygroundDashboard {
  readonly journal = new EventJournal();
  readonly commands = new CommandCenter(this.journal);
  private readonly metrics = new DashboardMetrics();
  readonly sessionId = crypto.randomUUID();
  readonly startedAt = Date.now();
  url = "";
  ready = false;
  busy = false;
  status = "starting";
  private server?: Server<undefined>;
  private peers: string[] = [];
  private assets = new Map<string, BuildArtifact>();
  private timer?: ReturnType<typeof setInterval>;
  private retainedNodes: ReturnType<PlaygroundDashboard["readNodes"]> = [];
  private messages = 0;
  private failed = 0;
  private latency = 0;
  private rate = 0;
  private lastMessages = 0;
  private lastSample = Date.now();
  private ticks = 0;
  private logListener = (event: PlaygroundMessage) => {
    this.journal.publish(event.type, event.nodeId ?? "playground", {
      message: event.message,
    });
  };

  constructor(
    private manager: ClusterManager,
    readonly clusterId: string,
    readonly controls = false,
  ) {}

  async start(
    options: { port?: number; openBrowser?: boolean; keepAlive?: boolean } = {},
  ) {
    const port =
      options.port ?? Number(process.env.RAFT_DASHBOARD_PORT ?? 3210);
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error("Invalid RAFT_DASHBOARD_PORT");
    const ports = process.env.RAFT_DASHBOARD_PEERS?.split(",") ?? [];
    if (
      ports.length > 12 ||
      ports.some((p) => !/^[1-9]\d{0,4}$/.test(p) || Number(p) > 65535)
    )
      throw new Error("Invalid RAFT_DASHBOARD_PEERS");
    this.peers = [...new Set(ports)].map((p) => `http://127.0.0.1:${  p}`);
    const bundle = await build({
      entrypoints: [new URL("./public/index.html", import.meta.url).pathname],
      target: "browser",
      plugins: [tailwind],
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!bundle.success) throw new Error(bundle.logs.map(String).join("\n"));
    for (const output of bundle.outputs) {
      const name = output.path.split("/").pop()!;
      this.assets.set(name === "index.html" ? "/" : `/${name}`, output);
    }
    const listen = (selectedPort: number) =>
      serve({
        hostname: "127.0.0.1",
        port: selectedPort,
        maxRequestBodySize: 1024,
        idleTimeout: 30,
        fetch: (request: Request) => this.handle(request),
        error: (error: Error) => {
          this.journal.publish("error", "studio", { message: error.message });
          return Response.json(
            { error: "Dashboard request failed" },
            { status: 500 },
          );
        },
      });
    try {
      this.server = listen(port);
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE" || port === 0)
        throw error;
      this.server = listen(0);
    }
    this.url = `http://127.0.0.1:${this.server.port}`;
    if (!options.keepAlive) this.server.unref();
    playgroundTelemetry.on("message", this.logListener);
    this.timer = setInterval(() => {
      this.journal.flush();
      if (++this.ticks % 3 === 0)
        this.journal.broadcast("state", this.snapshot());
    }, 100);
    this.timer.unref();
    console.log(`\n  Raft Observatory → ${this.url}\n`);
    if (
      options.openBrowser !== false &&
      process.env.RAFT_DASHBOARD_OPEN !== "0" &&
      !process.env.CI
    ) {
      const command =
        process.platform === "darwin"
          ? "open"
          : process.platform === "win32"
            ? "rundll32"
            : "xdg-open";
      const args =
        process.platform === "win32"
          ? ["url.dll,FileProtocolHandler", this.url]
          : [this.url];
      try {
        Bun.spawn([command, ...args], {
          stdout: "ignore",
          stderr: "ignore",
        }).unref();
      } catch {
        console.log(`  Open ${this.url} in your browser.`);
      }
    }
    return this.url;
  }

  observe(info: NodeInfo) {
    this.status = "running";
    if (info.stateMachine instanceof ObservatoryStateMachine)
      info.stateMachine.onCommand = (command) =>
        this.commands.applied(info, command);
    info.node.on("raftEvent", (event: RaftEvent) => {
      this.metrics.event(event.nodeId, event.type);
      this.journal.publish(event.type, event.nodeId, event.data);
    });
    this.journal.publish("node_added", info.nodeId, {
      weight: info.weight ?? info.config.voting.defaultWeight,
    });
  }

  private onAppend: ((from: string, to: string) => void) | undefined;

  rpc(
    nodeId: string,
    target: string,
    type: unknown,
    payload: object,
    phase: string,
    duration = 0,
    error = "",
  ) {
    const request = payload as { entries?: unknown[]; term?: number };
    this.metrics.rpc(nodeId, target, phase, duration);
    if (
      phase === "sent" &&
      type === "append_entries" &&
      request.entries?.length
    )
      this.onAppend?.(nodeId, target);
    const kind =
      type === "append_entries" && request.entries?.length === 0
        ? "heartbeat"
        : String(type);
    if (phase === "sent" || phase === "blocked") this.messages++;
    if (phase === "failed" || phase === "blocked") this.failed++;
    if (phase === "received") this.latency = duration;
    this.journal.publish("rpc", nodeId, {
      target,
      kind,
      phase,
      term: request.term,
      entries: request.entries?.length ?? 0,
      duration: Math.round(duration * 100) / 100,
      ...(error ? { error } : {}),
    });
  }

  private readNodes() {
    // Compare payloads within one frame without exposing their checksums.
    const variants = new Map<number, Map<string, number>>();
    function variant(index: number, checksum: string) {
      const row = variants.get(index) ?? new Map<string, number>();
      variants.set(index, row);
      if (!row.has(checksum)) row.set(checksum, row.size + 1);
      return row.get(checksum)!;
    }
    return this.manager
      .getAllNodes()
      .map(({ nodeId, node, stateMachine, weight, config }) => {
        const log = node.getLog();
        const last = log.getLastIndex();
        return {
          id: nodeId,
          role: node.getState(),
          running: node.isRunning(),
          term: node.getCurrentTerm(),
          commitIndex: node.getCommitIndex(),
          lastApplied: node.getLastApplied(),
          lastLogIndex: last,
          firstLogIndex: log.getFirstIndex(),
          weight:
            weight ??
            config.voting.weights?.[nodeId] ??
            config.voting.defaultWeight,
          weighted: config.voting.enableWeighting,
          weights: config.voting.weights ?? {},
          peers: node.getPeers(),
          configuration: node.getActiveConfiguration(),
          metrics: this.metrics.get(nodeId),
          commandCapable: stateMachine instanceof ObservatoryStateMachine,
          value:
            stateMachine instanceof CounterStateMachine
              ? stateMachine.getValue()
              : null,
          log: log
            .getEntries(Math.max(log.getFirstIndex(), last - 15))
            .map((entry) => ({
              index: entry.index,
              term: entry.term,
              type: entry.commandType,
              variant: variant(entry.index, entry.checksum),
            })),
        };
      });
  }

  snapshot() {
    const now = Date.now();
    if (now - this.lastSample >= 1000) {
      this.rate = Math.round(
        ((this.messages - this.lastMessages) * 1000) / (now - this.lastSample),
      );
      this.lastSample = now;
      this.lastMessages = this.messages;
    }
    const current = this.readNodes();
    this.metrics.sample(current, now);
    for (const node of current) node.metrics = this.metrics.get(node.id);
    if (current.length) this.retainedNodes = current;
    return {
      sessionId: this.sessionId,
      clusterId: this.clusterId,
      startedAt: this.startedAt,
      time: now,
      status: this.status,
      controls: this.controls,
      ready: this.ready,
      busy: this.busy,
      nodes: current.length ? current : this.retainedNodes,
      fault: this.manager.faults.active,
      blockedLinks: this.manager.getBlockedLinks(),
      commands: this.commands.snapshot(),
      metricsHistory: this.metrics.history,
      traffic: {
        messages: this.messages,
        failed: this.failed,
        rate: this.rate,
        latency: this.latency,
      },
      totalEvents: this.journal.sequence,
      historyLimit: HISTORY_LIMIT,
    };
  }

  async complete() {
    this.ready = false;
    this.status = "complete";
    this.journal.publish("session_complete", "playground", {
      message: "Scenario complete. Final state retained.",
    });
    this.journal.flush();
    this.journal.broadcast("state", this.snapshot());
    this.journal.close();
    // Let Bun flush queued SSE bytes before a showcase calls process.exit().
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async close() {
    clearInterval(this.timer);
    playgroundTelemetry.off("message", this.logListener);
    this.journal.close();
    await this.server?.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const allowedHosts = [
      this.url.slice(7),
      this.url.slice(7).replace("127.0.0.1", "localhost"),
    ];
    const json = (status: number, data: unknown) =>
      Response.json(data, {
        status,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    if (!allowedHosts.includes(request.headers.get("host") ?? ""))
      return json(403, { error: "Local requests only" });
    const origin = request.headers.get("origin");
    if (origin && !allowedHosts.some((host) => origin === `http://${host}`))
      return json(403, { error: "Origin not allowed" });
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/events") {
      this.server!.timeout(request, 0);
      return new Response(
        this.journal.connect(
          request.headers.get("last-event-id"),
          this.snapshot(),
        ),
        {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          },
        },
      );
    }
    if (request.method === "GET" && path === "/api/wal") {
      const results = [];
      for (const { nodeId, node } of this.manager.getAllNodes()) {
        try {
          const report = await node.getLog().inspectWAL();
          results.push({
            nodeId,
            status: report
              ? report.checksums
                ? "Verified"
                : "Unchecked"
              : "Disabled",
            report,
          });
        } catch {
          results.push({ nodeId, status: "Changed or unreadable" });
        }
      }
      return json(200, results);
    }
    if (request.method === "GET" && path === "/api/snapshots") {
      const results = [];
      for (const { nodeId, node } of this.manager.getAllNodes()) {
        try {
          const snapshot = await node.readSnapshot();
          if (!snapshot) {
            results.push({ nodeId, status: "None" });
            continue;
          }
          const { bytes, index, term } = snapshot;
          verifySnapshot(bytes, index, term);
          results.push({
            nodeId,
            status: "Verified",
            index,
            term,
            size: bytes.length,
          });
        } catch {
          results.push({ nodeId, status: "Unreadable or unverified" });
        }
      }
      return json(200, results);
    }
    if (request.method === "GET" && path === "/api/overview") {
      const nodes = this.readNodes();
      return json(200, {
        clusterId: this.clusterId,
        status: this.status,
        running: nodes.filter((n) => n.running).length,
        total: nodes.length,
        commit: Math.max(0, ...nodes.map((n) => n.commitIndex)),
        leaders: nodes
          .filter((n) => n.running && n.role === "leader")
          .map((n) => n.id)
          .join(", "),
      });
    }
    if (request.method === "GET" && path === "/api/clusters") {
      const urls = [...new Set([this.url, ...this.peers])];
      return json(
        200,
        await Promise.all(
          urls.map(async (url) => {
            try {
              const response = await fetch(`${url  }/api/overview`, {
                redirect: "error",
                signal: AbortSignal.timeout(1500),
              });
              if (!response.ok) throw new Error();
              const { clusterId, status, running, total, commit, leaders } =
                (await response.json()) as Record<string, unknown>;
              if (
                [clusterId, status, leaders].some(
                  (v) => typeof v !== "string",
                ) ||
                ![running, total, commit].every(Number.isSafeInteger)
              )
                throw new Error();
              return {
                url,
                clusterId,
                status,
                running,
                total,
                commit,
                leaders,
              };
            } catch {
              return { url, status: "Unavailable" };
            }
          }),
        ),
      );
    }
    if (request.method === "GET" && path === "/api/state")
      return json(200, this.snapshot());
    if (request.method === "GET" && path === "/api/export")
      return Response.json(
        { state: this.snapshot(), events: this.journal.history },
        {
          headers: {
            "Content-Disposition": 'attachment; filename="raft-session.json"',
            "Cache-Control": "no-store",
          },
        },
      );
    if (request.method === "POST" && path === "/api/action") {
      if (!this.controls)
        return json(403, { error: "This scenario is observation only" });
      if (!this.ready || this.busy)
        return json(409, { error: "Wait for the current operation to finish" });
      if (!request.headers.get("content-type")?.startsWith("application/json"))
        return json(415, { error: "Expected JSON" });
      let input: unknown;
      try {
        input = await request.json();
      } catch {
        return json(400, { error: "Invalid JSON" });
      }
      if (!input || typeof input !== "object")
        return json(400, { error: "Invalid action" });
      const { action, nodeId, operation, target, payload } = input as {
        action?: unknown;
        nodeId?: unknown;
        operation?: unknown;
        target?: unknown;
        payload?: unknown;
      };
      const actions = [
        "write",
        "burst",
        "fail-leader",
        "partition",
        ...Object.keys(scenarios),
        "heal",
        "snapshot",
        "transfer",
        "stop",
        "start",
        "dispatch",
      ];
      if (
        typeof action !== "string" ||
        !actions.includes(action) ||
        (nodeId !== undefined && typeof nodeId !== "string")
      ) {
        return json(400, { error: "Unknown action or invalid node ID" });
      }
      if (
        ["stop", "start", "transfer"].includes(action) &&
        (typeof nodeId !== "string" || !this.manager.getNode(nodeId))
      ) {
        return json(400, { error: "Select an existing node" });
      }
      if (action === "dispatch") {
        if (
          (operation !== "inspect" && operation !== "sha256") ||
          typeof target !== "string" ||
          (!["all", "followers"].includes(target) &&
            !this.manager.getNode(target)) ||
          typeof payload !== "string" ||
          Buffer.byteLength(payload, "utf8") > COMMAND_PAYLOAD_BYTES
        )
          return json(400, {
            error:
              "Choose a destination and a supported task. Payload limit: 512 UTF-8 bytes.",
          });
      }
      if (this.busy)
        return json(409, { error: "Another operation is already running" });
      this.busy = true;
      this.journal.publish("action", "studio", {
        message: `Running ${action}`,
        action,
        nodeId,
      });
      try {
        if (action === "dispatch") {
          const leader = this.manager.getLeader();
          if (!leader) throw new Error("No running leader");
          const peers = leader.node.getActiveConfiguration();
          const members = new Set([
            ...peers.newPeers,
            ...(peers.oldPeers ?? []),
          ]);
          const targets = this.manager
            .getAllNodes()
            .filter(
              (info) =>
                members.has(info.nodeId) &&
                (target === "all" ||
                  (target === "followers" && info.nodeId !== leader.nodeId) ||
                  target === info.nodeId),
            );
          if (
            !targets.length ||
            targets.some(
              (info) => !(info.stateMachine instanceof ObservatoryStateMachine),
            )
          )
            throw new Error(
              "No command-capable destination in the current voting configuration",
            );
          const commandId = await this.commands.dispatch(
            leader,
            targets.map((info) => info.nodeId),
            operation as CommandOperation,
            payload as string,
          );
          return json(200, { ok: true, commandId });
        }
        await this.execute(action, nodeId as string | undefined);
        this.journal.publish("action_complete", "studio", {
          message: `${action} completed`,
          action,
        });
        return json(200, { ok: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.journal.publish("error", "studio", { message, action });
        return json(409, { error: message });
      } finally {
        this.busy = false;
      }
    }
    const asset = this.assets.get(path);
    if (request.method === "GET" && asset)
      return new Response(asset, {
        headers: {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    return json(404, { error: "Not found" });
  }

  private async execute(action: string, nodeId?: string) {
    const leader = this.manager.getLeader();
    switch (action) {
      case "stop-pair": {
        await stopPair(
          this.manager
            .getAllNodes()
            .filter(
              (info) =>
                info.node.isRunning() && info.node.getState() === "follower",
            )
            .map((info) => info.nodeId),
          (id) => this.manager.stopNode(id),
        );
        break;
      }
      case "jitter": {
        this.manager.faults.inject("jitter");
        break;
      }
      case "loss": {
        this.manager.faults.inject("loss");
        break;
      }
      case "full": {
        this.manager.faults.inject("full");
        break;
      }
      case "slow": {
        this.manager.faults.inject("slow");
        break;
      }
      case "corrupt": {
        if (!leader) throw new Error("No running leader");
        const snapshot = await leader.node.readSnapshot();
        if (!snapshot) throw new Error("Create a snapshot first");
        const { bytes, index, term } = snapshot;
        verifySnapshot(bytes, index, term);
        bytes[bytes.length - 1] ^= 1;
        try {
          verifySnapshot(bytes, index, term);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== "Invalid snapshot checksum"
          )
            throw error;
          this.journal.publish("corruption_detected", leader.nodeId, {
            index,
            term,
            message: "Damaged snapshot copy rejected",
          });
          break;
        }
        throw new Error("Damaged snapshot copy passed validation");
      }
      case "redis": {
        this.manager.faults.inject("redis");
        break;
      }
      case "restart": {
        const follower = this.manager.getFollowers()[0];
        if (!leader || !follower)
          throw new Error("A leader and a running follower are required");
        let restart: Promise<void> | undefined;
        this.onAppend = (from, to) => {
          if (leader.nodeId !== from || follower.nodeId !== to) return;
          this.onAppend = undefined;
          restart = this.manager.restartNode(to);
          // The write may still be awaiting other replicas when restart fails.
          void restart.catch(() => {});
        };
        try {
          await this.manager.appendToLeader({ type: "increment", value: 1 });
        } finally {
          this.onAppend = undefined;
          await restart;
        }
        if (!restart) throw new Error("No matching replication observed");
        await this.manager.waitForStability();
        break;
      }
      case "rolling": {
        const voters = leader?.node.getActiveConfiguration();
        const nodes = this.manager.getAllNodes();
        if (
          !leader ||
          !voters ||
          voters.oldPeers ||
          voters.newPeers.length < 3 ||
          voters.newPeers.length !== nodes.length ||
          this.manager.getBlockedLinks().length ||
          this.manager.faults.active ||
          nodes.some(
            (info) =>
              info.config.voting.enableWeighting ||
              !voters.newPeers.includes(info.nodeId) ||
              !info.node.isRunning(),
          )
        )
          throw new Error(
            "Restore a stable cluster of at least three unweighted voters first",
          );
        await this.manager.waitForStability();
        for (const id of [
          ...voters.newPeers.filter((id) => id !== leader.nodeId),
          leader.nodeId,
        ]) {
          const current = this.manager.getLeader();
          if (
            !current ||
            this.manager.getFollowers().length !== nodes.length - 1
          )
            throw new Error("Cluster lost stability");
          if (current.nodeId === id) {
            await current.node.transferLeadership(
              this.manager.getFollowers()[0]!.nodeId,
            );
            await this.manager.waitForStability();
            if (this.manager.getLeader()?.nodeId === id)
              throw new Error("Leadership handoff failed");
          }
          await this.manager.restartNode(id);
          await this.manager.waitForStability();
          const target = this.manager.getLeader()!.node.getCommitIndex();
          const deadline = Date.now() + 10000;
          while (this.manager.getNode(id)!.node.getLastApplied() < target) {
            if (Date.now() > deadline)
              throw new Error("Restarted voter did not catch up");
            await Bun.sleep(100);
          }
          this.journal.publish("rolling_restart", id, {
            message: "Voter caught up",
            index: target,
          });
        }
        break;
      }
      case "write":
        await this.manager.appendToLeader({ type: "increment", value: 1 });
        break;
      case "burst":
        await Promise.all(
          Array.from({ length: 10 }, () =>
            this.manager.appendToLeader({ type: "increment", value: 1 }),
          ),
        );
        break;
      case "fail-leader":
        if (!leader) throw new Error("No running leader");
        await this.manager.stopNode(leader.nodeId);
        break;
      case "partition":
      case "isolate-leader": {
        if (this.manager.getBlockedLinks().length)
          throw new Error("Heal the current partition first");
        const nodes = this.manager
          .getAllNodes()
          .filter((info) => info.node.isRunning())
          .map((info) => info.nodeId);
        if (action === "isolate-leader") {
          await this.manager.simulateNetworkPartition(
            ...leaderPartition(nodes, leader?.nodeId),
          );
          break;
        }
        const minority = [
          leader?.nodeId,
          ...nodes.filter((id) => id !== leader?.nodeId),
        ]
          .filter((id): id is string => !!id)
          .slice(0, Math.floor(nodes.length / 2));
        if (!minority.length)
          throw new Error("At least two running nodes are needed");
        await this.manager.simulateNetworkPartition(
          minority,
          nodes.filter((id) => !minority.includes(id)),
        );
        break;
      }
      case "heal":
        this.manager.faults.clear();
        await Promise.all(
          this.manager
            .getAllNodes()
            .filter((info) => !info.node.isRunning())
            .map((info) => this.manager.startNode(info.nodeId)),
        );
        await this.manager.healNetworkPartition(
          this.manager.getAllNodes().map((info) => info.nodeId),
        );
        break;
      case "snapshot":
        if (!leader) throw new Error("No running leader");
        await leader.node.createSnapshot();
        break;
      case "transfer":
        if (!leader) throw new Error("No running leader");
        if (!this.manager.getNode(nodeId!)?.node.isRunning())
          throw new Error("The target node is stopped");
        await leader.node.transferLeadership(nodeId!);
        break;
      case "stop":
        await this.manager.stopNode(nodeId!);
        break;
      case "start":
        await this.manager.startNode(nodeId!);
        break;
    }
  }
}

export type DashboardState = ReturnType<PlaygroundDashboard["snapshot"]>;
