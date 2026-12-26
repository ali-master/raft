import {
  quorumFor,
  linkStatus,
  isHeartbeat,
  inspectFrame,
  eventFamily, describeEvent 
} from "./model";
import { scenarios } from "./chaos";
import { Analysis } from "./analysis";
import { useState, useEffect } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  Zap,
  X,
  Vote,
  Terminal,
  ShieldCheck,
  Send,
  Scissors,
  RotateCcw,
  Radio,
  Power,
  Play,
  Pause,
  Orbit,
  Network,
  LoaderCircle,
  Layers,
  HeartPulse,
  GitBranch,
  Gauge,
  Database,
  CircleDot,
  ChevronDown,
  ArrowUpRight,
  ArrowDownToLine,
  Activity,
} from "lucide-react";
import { Button } from "./components/ui/button";
import { Badge } from "./components/ui/badge";
import {
  TooltipTrigger,
  TooltipProvider,
  TooltipContent,
  Tooltip,
} from "./components/ui/tooltip";
import {
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuContent,
  DropdownMenu,
} from "./components/ui/dropdown-menu";
import { TabsTrigger, TabsList, Tabs } from "./components/ui/tabs";
import { ScrollArea } from "./components/ui/scroll-area";
import {
  DialogTitle,
  DialogHeader,
  DialogDescription,
  DialogContent,
  Dialog,
} from "./components/ui/dialog";
import { useObservatory } from "./use-observatory";
import { Topology } from "./topology";
import type { EventFamily, DashboardNode } from "./model";
import type { ObservatoryEvent } from "./journal";
import { cn } from "./lib/utils";
import { CommandCenterPanel } from "./command-center";
import { NodeMetricsPanel } from "./node-metrics";

const familyIcons = {
  consensus: Vote,
  replication: Layers,
  network: Radio,
  system: Terminal,
};
const familyColors = {
  consensus: "text-candidate",
  replication: "text-primary",
  network: "text-follower",
  system: "text-muted-foreground",
};
const format = new Intl.NumberFormat("en-US");
const clock = (time: number) =>
  new Date(time).toLocaleTimeString("en-GB", { hour12: false });

function Hint({ children, text }: { children: ReactNode; text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent sideOffset={8}>{text}</TooltipContent>
    </Tooltip>
  );
}

function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail: ReactNode;
}) {
  return (
    <div className="min-w-0 border-r border-border px-4 py-1 first:pl-0 last:border-0 md:px-7">
      <p className="metric-label">{label}</p>
      <div className="mt-2 flex items-baseline gap-2">
        <span className="mono text-[25px] font-light tracking-tight md:text-[29px]">
          {value}
        </span>
      </div>
      <p className="mt-1.5 truncate text-[10px] text-muted-foreground">
        {detail}
      </p>
    </div>
  );
}

function Replication({
  nodes,
  selected,
  onSelect,
}: {
  nodes: DashboardNode[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const max = Math.max(0, ...nodes.map((node) => node.lastLogIndex));
  const start = Math.max(1, max - 11);
  const indices = Array.from({ length: 12 }, (_, i) => start + i);
  return (
    <section id="replication" className="panel scroll-mt-6 overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-5 md:px-6">
        <div>
          <h2 className="section-heading">A shared memory</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            The same story, replicated across every node.
          </p>
        </div>
        <Layers className="size-4 text-muted-foreground" />
      </div>
      <div className="overflow-x-auto px-5 py-4 md:px-6">
        <div className="min-w-[560px]">
          <div className="mb-2 grid grid-cols-[96px_1fr_50px] items-center gap-3 text-[9px] text-muted-foreground">
            <span className="eyebrow">NODE / LOG</span>
            <div className="grid grid-cols-12 gap-1.5">
              {indices.map((index) => (
                <span key={index} className="mono text-center">
                  {index <= max ? `#${index}` : "·"}
                </span>
              ))}
            </div>
            <span className="text-right">VALUE</span>
          </div>
          {!nodes.length && (
            <p className="py-7 text-xs text-muted-foreground">
              Waiting for the first replicated entry…
            </p>
          )}
          {nodes.map((node) => (
            <div
              key={node.id}
              className={cn(
                "grid grid-cols-[96px_1fr_50px] items-center gap-3 rounded-lg py-1.5",
                !node.running && "opacity-45",
              )}
            >
              <Button
                variant="ghost"
                size="sm"
                className={cn(
                  "h-9 justify-start gap-2 px-0 font-mono text-[11px]",
                  selected === node.id && "text-primary",
                )}
                onClick={() => onSelect(node.id)}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    node.role === "leader" ? "bg-primary" : "bg-follower",
                  )}
                />
                {node.id}
              </Button>
              <div className="grid grid-cols-12 gap-1.5">
                {indices.map((index) => {
                  const entry = node.log.find((item) => item.index === index);
                  const snapshot =
                    index < node.firstLogIndex && index <= node.lastApplied;
                  const stage = snapshot
                    ? "snapshot"
                    : !entry
                      ? "empty"
                      : index <= node.lastApplied
                        ? "applied"
                        : index <= node.commitIndex
                          ? "committed"
                          : "pending";
                  const text = snapshot
                    ? `#${index} compacted into snapshot`
                    : entry
                      ? `#${index} · term ${entry.term} · ${entry.type} · ${stage}`
                      : `#${index} · no entry`;
                  return (
                    <Hint key={index} text={text}>
                      <div
                        tabIndex={0}
                        aria-label={`${node.id} ${text}`}
                        className={cn("log-cell", stage)}
                      >
                        {snapshot ? (
                          <Database className="size-3" />
                        ) : entry ? (
                          `T${entry.term}`
                        ) : (
                          ""
                        )}
                      </div>
                    </Hint>
                  );
                })}
              </div>
              <span className="mono text-right text-[13px]">
                {node.value === null ? "KV" : format.format(node.value)}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap gap-5 border-t border-border px-6 py-3 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-2">
          <span className="legend-dot bg-follower" />
          Applied
        </span>
        <span className="flex items-center gap-2">
          <span className="legend-dot bg-primary" />
          Committed
        </span>
        <span className="flex items-center gap-2">
          <span className="size-1.5 rounded-full border border-muted-foreground" />
          Pending
        </span>
        <span className="flex items-center gap-2">
          <span className="legend-dot bg-candidate" />
          Snapshot
        </span>
        <span className="ml-auto">Latest 12 positions</span>
      </div>
    </section>
  );
}

function App() {
  const live = useObservatory();
  const { connected, omitted, reducedMotion } = live;
  const [cursor, setCursor] = useState<{
    frames: typeof live.history;
    events: ObservatoryEvent[];
    index: number;
  } | null>(null);
  const review =
    cursor && cursor.frames[0]?.sessionId === live.state?.sessionId
      ? cursor
      : null;
  const frames = review?.frames ?? live.history;
  const { state, events, packets } = review
    ? inspectFrame(review.frames[review.index]!, review.events)
    : live;
  const [selected, setSelected] = useState("");
  const [tab, setTab] = useState("activity");
  const [frozen, setFrozen] = useState<ObservatoryEvent[] | null>(null);
  const [detail, setDetail] = useState<ObservatoryEvent | null>(null);
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  const [navigation, setNavigation] = useState("overview");
  const [commandTarget, setCommandTarget] = useState("followers");
  const nodes = state?.nodes ?? [];
  const quorum = quorumFor(nodes, state?.blockedLinks ?? []);
  const active = nodes.filter((node) => node.running);
  const selectedNode =
    nodes.find((node) => node.id === selected) ?? quorum.leader ?? nodes[0];
  const controls = !!state?.controls;
  const disabled =
    !!review || !connected || !state?.ready || !!pending || !!state?.busy;
  const term = Math.max(0, ...nodes.map((node) => node.term));
  const commitIndex =
    quorum.leader?.commitIndex ??
    Math.max(0, ...nodes.map((node) => node.commitIndex));
  const filtered = (frozen ?? events)
    .filter((event) =>
      tab === "activity"
        ? !isHeartbeat(event) && event.type !== "metrics_updated"
        : eventFamily(event) === tab,
    )
    .slice(0, 80);
  const startupError =
    state?.status === "error"
      ? events.find((event) => event.type === "error")
      : undefined;
  const sessionLabel = review
    ? "Historical view"
    : state?.status === "complete"
      ? "Session complete"
      : state?.status === "error"
        ? "Startup failed"
        : connected
          ? "Live session"
          : "Reconnecting";

  useEffect(() => {
    if (!notice || notice.error) return;
    const timeout = setTimeout(setNotice, 4500, null);
    return () => clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    setFrozen(null);
    setDetail(null);
    setCursor(null);
    setSelected("");
    setNotice(null);
    setCommandTarget("followers");
  }, [state?.sessionId]);

  async function action(name: string, nodeId?: string) {
    setPending(name);
    setNotice(null);
    try {
      const response = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: name, nodeId }),
      });
      const result = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Operation failed");
      const messages: Record<string, string> = {
        write: "Entry committed. Watch it reach every state machine.",
        burst: "10 entries committed to the cluster.",
        "fail-leader":
          "Leader stopped. The remaining nodes will elect a successor.",
        partition: "Network split. Watch the majority and minority diverge.",
        heal: "All nodes reconnected. The cluster has stabilized.",
        snapshot: "Snapshot requested. Inspect the compaction in the log.",
        transfer: "Leadership transferred.",
        stop: "Node stopped.",
        start: "Node started. Catching up with the cluster.",
      };
      setNotice({
        message: messages[name] ?? "Operation completed.",
        error: false,
      });
    } catch (error) {
      setNotice({
        message: error instanceof Error ? error.message : String(error),
        error: true,
      });
    } finally {
      setPending("");
    }
  }

  const select = (id: string) => setSelected(id);
  const onAction = (name: string, nodeId?: string) => {
    if (controls && !disabled) void action(name, nodeId);
  };

  return (
    <TooltipProvider delayDuration={300}>
      <a
        href="#overview"
        className="sr-only z-50 focus:not-sr-only focus:absolute focus:bg-primary focus:p-3 focus:text-primary-foreground"
      >
        Skip to cluster
      </a>
      <header className="studio-header">
        <div className="studio-shell flex h-[76px] items-center justify-between gap-4">
          <a
            href="#overview"
            className="flex items-center gap-3"
            aria-label="Raft Observatory home"
          >
            <Orbit className="brand-mark size-8" strokeWidth={1.3} />
            <span className="text-[19px] font-semibold tracking-[-.06em]">
              raft<span className="text-primary">.</span>
            </span>
            <span className="mx-1 hidden h-4 w-px bg-border sm:block" />
            <span className="hidden text-[11px] tracking-[.04em] text-muted-foreground sm:block">
              OBSERVATORY
            </span>
          </a>
          <nav
            aria-label="Dashboard sections"
            className="hidden items-center gap-1 md:flex"
          >
            {[
              ["overview", "Overview", Orbit],
              ["commands", "Commands", Send],
              ["metrics", "Metrics", Gauge],
              ["replication", "Replication", Layers],
              ["activity", "Activity", Activity],
            ]
              .filter(([id]) => id !== "commands" || controls)
              .map(([id, label, Icon]) => {
                const ItemIcon = Icon as typeof Orbit;
                return (
                  <a
                    key={String(id)}
                    href={`#${id}`}
                    onClick={() => setNavigation(String(id))}
                    className={cn("nav-link", navigation === id && "active")}
                    aria-current={navigation === id ? "location" : undefined}
                  >
                    <ItemIcon className="size-3.5" />
                    {String(label)}
                  </a>
                );
              })}
          </nav>
          <div className="flex items-center gap-4">
            <span
              role="status"
              className="flex items-center gap-2 text-[11px] text-muted-foreground"
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  connected && state?.status !== "error"
                    ? "live-dot"
                    : "bg-primary",
                )}
              />
              {sessionLabel}
            </span>
            <Hint text="Download the latest 2,000 events and current cluster state">
              <Button
                variant="outline"
                size="icon-sm"
                className="rounded-full"
                asChild
              >
                <a href="/api/export" download aria-label="Export session">
                  <ArrowDownToLine className="size-3.5" />
                </a>
              </Button>
            </Hint>
          </div>
        </div>
      </header>

      <main id="overview" className="studio-shell pb-8">
        <section className="enter flex flex-wrap items-end justify-between gap-6 pb-8 pt-10">
          <div>
            <p className="eyebrow mb-3 flex items-center gap-2">
              <span className="h-px w-5 bg-primary" />A living view of
              distributed systems
            </p>
            <h1 className="hero-title">
              Consensus, <em>in motion.</em>
            </h1>
            <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">
              Every heartbeat. Every vote. One shared truth.
            </p>
          </div>
          {controls ? (
            <div className="flex items-center gap-2 pb-1">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    className="h-10 rounded-full px-4 text-xs"
                    disabled={disabled}
                  >
                    <Zap className="size-3.5" />
                    Experiment
                    <ChevronDown className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64 p-2">
                  <DropdownMenuLabel className="eyebrow px-2 py-2">
                    Introduce a little chaos
                  </DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => onAction("burst")}>
                    <Layers />
                    Append 10 entries
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onAction("fail-leader")}>
                    <Power />
                    Stop the leader
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onAction("partition")}>
                    <Scissors />
                    Split the network
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => onAction("heal")}>
                    <RotateCcw />
                    Reconnect all nodes
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onAction("snapshot")}>
                    <Database />
                    Create a snapshot
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                className="h-10 rounded-full px-5 text-xs shadow-[0_0_26px_#f2b58d14]"
                disabled={disabled}
                onClick={() => onAction("write")}
              >
                {pending === "write" ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <span className="mr-1 text-lg leading-none">+</span>
                )}
                Append entry
                <ArrowUpRight className="ml-1 size-3.5" />
              </Button>
            </div>
          ) : (
            <Badge
              variant="outline"
              className="gap-2 rounded-full px-3 py-2 font-normal text-muted-foreground"
            >
              <Radio className="size-3" />
              Observing{" "}
              {state?.clusterId.replace(/-showcase$/, "") ?? "playground"}
            </Badge>
          )}
        </section>

        {state && (
          <div className="mb-5 flex flex-wrap items-center gap-4 rounded-xl border p-4 text-xs">
            <label htmlFor="history">Time travel</label>
            <input
              id="history"
              className="min-w-32 flex-1 accent-primary"
              type="range"
              min={0}
              max={frames.length}
              value={review?.index ?? frames.length}
              disabled={pending !== "" || !frames.length}
              aria-valuetext={
                review ? new Date(state.time).toLocaleTimeString() : "Live"
              }
              onChange={(event) => {
                const index = event.target.valueAsNumber;
                setFrozen(null);
                setDetail(null);
                setCursor(
                  index === frames.length
                    ? null
                    : { frames, events: review?.events ?? live.events, index },
                );
              }}
            />
            <span className="mono">
              {new Date(state.time).toLocaleTimeString()}
            </span>
            <Button
              size="sm"
              disabled={!review}
              onClick={() => {
                setFrozen(null);
                setDetail(null);
                setCursor(null);
              }}
            >
              {review ? "Return to live" : "Latest"}
            </Button>
          </div>
        )}

        {controls && (
          <details className="mb-5 rounded-xl border p-4 text-xs">
            <summary className="cursor-pointer font-medium">
              Chaos Studio{" "}
              {state?.fault && (
                <span className="text-primary"> · Active {state.fault}</span>
              )}
            </summary>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              {Object.entries(scenarios).map(([name, [label, description]]) => (
                <div
                  key={name}
                  className="flex items-center justify-between gap-4 rounded-lg bg-muted/40 p-3"
                >
                  <p className="text-muted-foreground">{description}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => onAction(name)}
                  >
                    {label}
                  </Button>
                </div>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => onAction("heal")}
              >
                Restore cluster
              </Button>
              <span>Clears simulated faults and starts stopped nodes.</span>
            </div>
          </details>
        )}

        {state && (
          <Analysis
            key={state.sessionId + (review ? state.time : "live")}
            state={state}
            events={events}
          />
        )}

        {(notice ||
          startupError ||
          (!connected && state && state.status !== "complete")) && (
          <div
            role="alert"
            className={cn(
              "mb-5 flex items-center justify-between gap-4 rounded-xl border p-4 text-xs",
              notice?.error || startupError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-primary/20 bg-primary/5 text-primary",
            )}
          >
            <span>
              {notice?.message ??
                (startupError
                  ? describeEvent(startupError)
                  : "Connection interrupted. Displaying the last known state; reconnecting automatically…")}
            </span>
            {notice && (
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => setNotice(null)}
                aria-label="Dismiss notification"
              >
                <X />
              </Button>
            )}
          </div>
        )}

        <section
          aria-label="Live cluster metrics"
          className="enter enter-delay mb-7 grid grid-cols-3 gap-y-5 border-y border-border py-6 md:grid-cols-5"
        >
          <Stat
            label="Current term"
            value={nodes.length ? String(term).padStart(2, "0") : "—"}
            detail="Election generation"
          />
          <Stat
            label="Commit index"
            value={nodes.length ? `#${commitIndex}` : "—"}
            detail="Confirmed by a voting majority"
          />
          <Stat
            label="Nodes online"
            value={
              <>
                {String(active.length).padStart(2, "0")}
                <span className="text-base text-muted-foreground">
                  {" "}
                  / {String(nodes.length).padStart(2, "0")}
                </span>
              </>
            }
            detail={
              quorum.total
                ? `${quorum.required} of ${quorum.total} ${(quorum.leader ?? nodes[0])?.weighted ? "weight" : "votes"} required`
                : "Establishing quorum"
            }
          />
          <Stat
            label="Message flow"
            value={
              <>
                {format.format(state?.traffic.rate ?? 0)}
                <span className="ml-1 text-xs text-muted-foreground">/s</span>
              </>
            }
            detail="Actual outgoing Raft RPCs"
          />
          <Stat
            label="Round trip"
            value={
              <>
                {state ? state.traffic.latency.toFixed(1) : "—"}
                <span className="ml-1 text-xs text-muted-foreground">ms</span>
              </>
            }
            detail="Latest successful response"
          />
        </section>

        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px] xl:gap-6 xl:grid-cols-[minmax(0,1fr)_344px]">
          <div className="min-w-0 space-y-5 xl:space-y-6">
            <section className="panel topology-surface enter enter-delay">
              <div className="relative z-10 flex items-start justify-between gap-3 px-5 pt-5 md:px-6">
                <div>
                  <h2 className="section-heading">The living cluster</h2>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {nodes.length
                      ? `${nodes.length} nodes · select one to look closer`
                      : "Starting a real Raft cluster…"}
                  </p>
                </div>
                <Badge
                  variant="outline"
                  className={cn(
                    "gap-1.5 rounded-full border-healthy/20 bg-healthy/5 px-2.5 py-1 font-normal text-[10px]",
                    quorum.healthy
                      ? "text-healthy"
                      : "text-primary border-primary/20 bg-primary/5",
                  )}
                >
                  {quorum.healthy ? (
                    <ShieldCheck className="size-3" />
                  ) : (
                    <CircleDot className="size-3" />
                  )}
                  {!nodes.length
                    ? "Initializing"
                    : !connected
                      ? "Last known state"
                      : quorum.healthy
                        ? "Quorum available"
                        : "Quorum unavailable"}
                </Badge>
              </div>
              <Topology
                nodes={nodes}
                blocked={state?.blockedLinks ?? []}
                packets={packets}
                selected={selectedNode?.id ?? ""}
                onSelect={select}
                reducedMotion={reducedMotion}
                connected={connected}
              />
              {state && selectedNode && (
                <details className="border-t px-5 py-3 text-xs">
                  <summary className="cursor-pointer">
                    Link status · {selectedNode.id}
                  </summary>
                  <table className="w-full text-left mono mt-3">
                    <caption className="text-muted-foreground">
                      Latest RPC round trip within 5 seconds
                    </caption>
                    <thead>
                      <tr>
                        <th>Peer</th>
                        <th>Outbound</th>
                        <th>Inbound</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nodes
                        .filter((n) => n.id !== selectedNode.id)
                        .map((n) => {
                          const status = (from: string, to: string) =>
                            !n.running || !selectedNode.running
                              ? "Offline"
                              : state.blockedLinks.includes(`${from  }->${  to}`)
                                ? "Blocked"
                                : linkStatus(events, from, to, state.time);
                          return (
                            <tr key={n.id}>
                              <td className="py-2">{n.id}</td>
                              <td>{status(selectedNode.id, n.id)}</td>
                              <td>{status(n.id, selectedNode.id)}</td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </details>
              )}
              <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-4 text-[10px] text-muted-foreground md:px-6">
                <div className="flex flex-wrap gap-4">
                  <span className="flex items-center gap-1.5">
                    <span className="legend-dot bg-primary" />
                    Leader
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="legend-dot bg-follower" />
                    Follower
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="legend-dot bg-candidate" />
                    Candidate
                  </span>
                </div>
                <Hint text="Each particle is a real outgoing RPC. Motion is slowed for readability and capped at 80 concurrent particles; events continue to stream.">
                  <span tabIndex={0} className="flex items-center gap-1.5">
                    <HeartPulse className="size-3" />
                    {reducedMotion
                      ? "Reduced motion"
                      : "Real traffic · slowed motion"}
                  </span>
                </Hint>
              </div>
            </section>
            {controls && (
              <CommandCenterPanel
                key={state?.sessionId ?? "starting"}
                state={state}
                disabled={disabled}
                target={commandTarget}
                onTarget={setCommandTarget}
              />
            )}
            <Replication
              nodes={nodes}
              selected={selectedNode?.id ?? ""}
              onSelect={select}
            />
          </div>

          <aside className="min-w-0 space-y-5 xl:space-y-6">
            <section
              aria-label="Node inspector"
              className="panel overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-border px-5 py-4">
                <h2 className="eyebrow">Under the surface</h2>
                <CircleDot className="size-3.5 text-muted-foreground" />
              </div>
              <div className="px-5 pb-5 pt-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={cn(
                        "flex size-9 items-center justify-center rounded-xl border border-border bg-secondary",
                        selectedNode?.role === "leader"
                          ? "text-primary"
                          : "text-follower",
                      )}
                    >
                      <Network className="size-4" />
                    </span>
                    <div>
                      <h3 className="mono text-sm font-medium">
                        {selectedNode?.id ?? "Waiting for nodes"}
                      </h3>
                      <p className="mt-0.5 text-[10px] text-muted-foreground">
                        {selectedNode?.running
                          ? "Participating in consensus"
                          : selectedNode
                            ? "Offline · membership retained"
                            : "Connecting to Redis"}
                      </p>
                    </div>
                  </div>
                  {selectedNode && (
                    <Badge
                      variant="outline"
                      className={cn(
                        "rounded-md border-border text-[9px] font-normal capitalize",
                        selectedNode.role === "leader"
                          ? "text-primary"
                          : "text-follower",
                      )}
                    >
                      {selectedNode.running ? selectedNode.role : "stopped"}
                    </Badge>
                  )}
                </div>
                {[
                  ["Node term", selectedNode?.term ?? "—"],
                  [
                    "Committed / applied",
                    selectedNode
                      ? `${selectedNode.commitIndex} / ${selectedNode.lastApplied}`
                      : "—",
                  ],
                  [
                    "State machine value",
                    selectedNode
                      ? (selectedNode.value ?? "Key-value store")
                      : "—",
                  ],
                  ["Voting weight", selectedNode?.weight ?? "—"],
                  ["Outgoing RPC / sec", selectedNode?.metrics.rate ?? "—"],
                  [
                    "p95 response",
                    selectedNode?.metrics.p95 == null
                      ? "—"
                      : `${selectedNode.metrics.p95.toFixed(1)} ms`,
                  ],
                  ["Failed / blocked", selectedNode?.metrics.failed ?? "—"],
                ].map(([label, value]) => (
                  <div key={label} className="inspector-stat">
                    <span className="text-muted-foreground">{label}</span>
                    <span className="mono">{String(value)}</span>
                  </div>
                ))}
                {controls && selectedNode && (
                  <div className="mt-3 flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 flex-1 text-[10px]"
                      disabled={disabled}
                      onClick={() =>
                        onAction(
                          selectedNode.running ? "stop" : "start",
                          selectedNode.id,
                        )
                      }
                    >
                      <Power className="size-3" />
                      {selectedNode.running ? "Stop node" : "Start node"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 flex-1 text-[10px]"
                      disabled={
                        disabled ||
                        !selectedNode.running ||
                        selectedNode.role === "leader"
                      }
                      onClick={() => onAction("transfer", selectedNode.id)}
                    >
                      <GitBranch className="size-3" />
                      Make leader
                    </Button>
                  </div>
                )}
                {controls && selectedNode?.commandCapable && (
                  <Button
                    asChild
                    variant="ghost"
                    className="mt-3 h-9 w-full justify-between text-[11px] text-primary"
                  >
                    <a
                      href="#commands"
                      onClick={() => {
                        setCommandTarget(selectedNode.id);
                        setNavigation("commands");
                      }}
                    >
                      <Send className="size-3" />
                      Send a task to {selectedNode.id}
                      <ArrowUpRight className="size-3" />
                    </a>
                  </Button>
                )}
              </div>
            </section>

            <section
              id="activity"
              className="panel scroll-mt-6 overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 px-5 pb-3 pt-5">
                <div className="flex items-center gap-2">
                  <h2 className="section-heading">The pulse</h2>
                  <span className="mono text-[10px] text-muted-foreground">
                    {format.format(state?.totalEvents ?? 0)}
                  </span>
                </div>
                <Hint
                  text={
                    frozen
                      ? "Resume the event feed"
                      : "Freeze the feed; the cluster keeps running"
                  }
                >
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => setFrozen(frozen ? null : events)}
                    aria-label={
                      frozen ? "Resume event feed" : "Pause event feed"
                    }
                  >
                    {frozen ? (
                      <Play className="size-3" />
                    ) : (
                      <Pause className="size-3" />
                    )}
                  </Button>
                </Hint>
              </div>
              <Tabs value={tab} onValueChange={setTab} className="px-5">
                <TabsList className="h-8 w-full bg-background/70 p-1">
                  {[
                    ["activity", "Highlights"],
                    ["consensus", "Votes"],
                    ["replication", "Log"],
                    ["network", "RPC"],
                  ].map(([value, label]) => (
                    <TabsTrigger
                      key={value}
                      value={value!}
                      className="h-6 flex-1 rounded-sm text-[10px]"
                    >
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
              <div className="flex items-center justify-between px-5 py-3 text-[9px] text-muted-foreground">
                <span>
                  {frozen
                    ? "FEED PAUSED · CLUSTER STILL LIVE"
                    : "LIVE EVENT STREAM"}
                </span>
                <span className="mono">SSE</span>
              </div>
              <ScrollArea
                className="feed-scroll h-[397px] px-5"
                aria-label="Cluster events"
              >
                {!filtered.length && (
                  <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-center">
                    <Radio
                      className="size-6 text-muted-foreground/50"
                      strokeWidth={1}
                    />
                    <p className="text-xs text-muted-foreground">
                      {state?.status === "complete"
                        ? "No retained events in this category."
                        : "Listening for the next event."}
                    </p>
                    <p className="max-w-48 text-[10px] leading-relaxed text-muted-foreground/70">
                      {tab === "activity"
                        ? "Heartbeat traffic lives in the RPC tab. Major transitions appear here."
                        : "Events appear as the cluster runs."}
                    </p>
                  </div>
                )}
                {filtered.map((event) => {
                  const family: EventFamily = eventFamily(event);
                  const Icon = familyIcons[family];
                  return (
                    <button
                      type="button"
                      key={event.id}
                      className="event-row"
                      onClick={() => setDetail(event)}
                    >
                      <span
                        className={cn(
                          "event-icon",
                          event.type === "error"
                            ? "text-destructive"
                            : familyColors[family],
                        )}
                      >
                        <Icon className="size-3" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="mono truncate text-[10px] text-muted-foreground">
                            {event.nodeId}
                          </span>
                          <time
                            dateTime={new Date(event.time).toISOString()}
                            className="mono shrink-0 text-[9px] text-muted-foreground/70"
                          >
                            {clock(event.time)}
                          </time>
                        </span>
                        <span className="mt-1 block break-words text-[11px] leading-[1.6] text-foreground/90">
                          {describeEvent(event)}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </ScrollArea>
              <div className="flex items-center justify-between border-t border-border px-5 py-3 text-[9px] text-muted-foreground">
                <span>
                  {omitted
                    ? `${format.format(omitted)} older events outside replay window`
                    : "Select an event for its full payload"}
                </span>
                <ArrowUpRight className="size-3" />
              </div>
            </section>
          </aside>
        </div>

        <NodeMetricsPanel
          state={state}
          selected={selectedNode?.id ?? ""}
          onSelect={select}
          connected={connected}
        />

        <footer className="mt-7 flex flex-wrap items-center justify-between gap-3 border-t border-border py-5 text-[10px] text-muted-foreground">
          <div className="flex items-center gap-2">
            <Orbit className="size-3.5 text-primary" />
            <span>Many nodes. One decision.</span>
            <span className="mx-2 text-border">/</span>
            <span className="mono">{state?.clusterId ?? "Connecting…"}</span>
          </div>
          <div className="flex items-center gap-4">
            <span>{format.format(state?.traffic.messages ?? 0)} RPCs</span>
            <span>
              {format.format(state?.traffic.failed ?? 0)} failed / blocked
            </span>
            <span className="rounded-full border border-border px-2 py-1">
              Bun + SSE
            </span>
          </div>
        </footer>
        <div role="status" aria-live="polite" className="sr-only">
          {pending
            ? `Running ${pending}`
            : state?.ready
              ? "Cluster ready"
              : state?.status === "error"
                ? "Cluster failed to start"
                : "Waiting for cluster"}
        </div>
      </main>

      <Dialog
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Terminal className="size-4 text-primary" />
              Event #{detail?.id}
            </DialogTitle>
            <DialogDescription>
              {detail
                ? `${detail.nodeId} · ${detail.type} · ${clock(detail.time)}`
                : "Event details"}
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm">{detail && describeEvent(detail)}</p>
          <ScrollArea className="max-h-80 rounded-lg bg-background p-4">
            <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-follower">
              {JSON.stringify(detail?.data, null, 2)}
            </pre>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
