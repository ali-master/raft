import {
  voteResponses,
  snapshotRows,
  safetyIssues,
  quorumFor,
  logDiff,
  lagBand,
  incidentTimeline,
  electionSteps,
  describeEvent,
  compareBenchmarks,
} from "./model";
import { simulate } from "./simulator";
import { useState } from "react";
import type { DashboardState } from "./server";
import type { ObservatoryEvent } from "./journal";
import { Button } from "./components/ui/button";

function ElectionReplay({ events }: { events: ObservatoryEvent[] }) {
  const [selected, select] = useState<number>();
  const steps = electionSteps(events);
  const position = steps.findIndex((step) => step.id === selected);
  const index = position < 0 ? steps.length - 1 : position;
  const step = steps[index];
  if (!step) return <p>No election events retained yet.</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!index}
          onClick={() => select(steps[0].id)}
        >
          First
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!index}
          onClick={() => select(steps[index - 1].id)}
        >
          Previous
        </Button>
        <span className="mono">
          {index + 1} / {steps.length}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={index === steps.length - 1}
          onClick={() => select(steps[index + 1].id)}
        >
          Next
        </Button>
        <Button
          size="sm"
          disabled={selected === undefined}
          onClick={() => select(undefined)}
        >
          Follow latest
        </Button>
      </div>
      {selected !== undefined && position < 0 && (
        <p>Selected event expired. Showing latest.</p>
      )}
      <p aria-live="polite" className="break-words">
        <span className="mono text-primary">
          #{step.id} · {new Date(step.time).toLocaleTimeString()} ·{" "}
          {step.nodeId}
        </span>
        {" · "}Term {String(step.data.term ?? "unknown")} —{" "}
        {describeEvent(step)}
      </p>
    </div>
  );
}

export function Analysis({
  state,
  events,
}: {
  state: DashboardState;
  events: ObservatoryEvent[];
}) {
  const issues = safetyIssues(state.nodes, events);
  const [expanded, setExpanded] = useState(false);
  return (
    <section
      aria-label="Cluster analysis"
      className="mb-5 divide-y rounded-xl border px-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Hide analysis" : "Explore cluster"}{" "}
          {expanded ? "−" : "+"}
        </Button>
        {issues.length ? (
          <ul role="alert" className="py-4 text-destructive">
            {issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        ) : (
          <p className="py-4 text-muted-foreground">
            Safety checks ·{" "}
            {state.nodes.length
              ? "No violations observed in retained data"
              : "Waiting for nodes"}
          </p>
        )}
      </div>
      {expanded && (
        <div className="divide-y">
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Election replay
            </summary>
            <div className="pt-4">
              <ElectionReplay events={events} />
            </div>
          </details>
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Log comparison
            </summary>
            <div className="pt-4">
              <div className="overflow-auto max-h-80">
                <table className="w-full text-left mono whitespace-nowrap">
                  <thead>
                    <tr>
                      <th>Index</th>
                      {state.nodes.map((n) => (
                        <th key={n.id}>{n.id}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {logDiff(state.nodes).map((row) => (
                      <tr
                        key={row.index}
                        className={row.conflict ? "text-destructive" : ""}
                      >
                        <th>
                          #{row.index} {row.conflict && "Differs"}
                        </th>
                        {row.cells.map((cell, i) => (
                          <td key={state.nodes[i].id} className="py-2 pr-4">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-muted-foreground">
                Last 16 entries per node · term, command type and payload
                variant at each index
              </p>
            </div>
          </details>
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Voting quorum
            </summary>
            <div className="pt-4">
              {quorumFor(state.nodes, state.blockedLinks).groups.map(
                (group) => (
                  <div key={group.name} className="mb-3 space-y-2">
                    <p>
                      {group.name} · reachable {group.available} / {group.total}{" "}
                      · requires more than {group.total / 2}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {group.voters.map((v) => (
                        <span
                          key={v.id}
                          className={
                            v.reachable
                              ? "rounded bg-primary/10 p-2 text-primary"
                              : "rounded bg-muted p-2"
                          }
                        >
                          {v.id} × {v.weight} ·{" "}
                          {v.reachable ? "reachable" : "unavailable"}
                        </span>
                      ))}
                    </div>
                  </div>
                ),
              )}
              <p className="text-muted-foreground">
                Estimated connectivity from the leader. Observed replies in each
                candidate's current term appear below.
              </p>
              {state.nodes.map((n) => {
                const votes = voteResponses(events, n);
                return (
                  votes && (
                    <p key={n.id}>
                      {n.id} · T{n.term} · {votes}
                    </p>
                  )
                );
              })}
            </div>
          </details>
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Replication heatmap
            </summary>
            <div className="pt-4">
              <p className="mb-3 text-muted-foreground">
                Entries behind the highest running commit · 0 / 1–9 / 10+ · dash
                means no sample
              </p>
              <div className="overflow-x-auto">
                <table className="mono border-separate text-center">
                  <thead>
                    <tr>
                      <th>Node</th>
                      {state.metricsHistory.slice(-20).map((s) => (
                        <th className="px-1 text-[10px]" key={s.time}>
                          {new Date(s.time).toLocaleTimeString([], {
                            minute: "2-digit",
                            second: "2-digit",
                          })}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {state.nodes.map((n) => (
                      <tr key={n.id}>
                        <th className="pr-3 whitespace-nowrap">{n.id}</th>
                        {state.metricsHistory.slice(-20).map((s) => {
                          const lag = s.nodes[n.id]?.lag;
                          return (
                            <td
                              key={s.time}
                              className={`rounded p-2 ${lagBand(lag)}`}
                            >
                              {lag ?? "—"}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Snapshot explorer
            </summary>
            <div className="mt-4 space-y-3">
              {state.controls && <SnapshotCheck />}
              <p className="text-muted-foreground">
                Retained creation events · application bytes
              </p>
              {snapshotRows(events).map((row) => (
                <p key={row.id} className="mono">
                  {row.nodeId} · T{row.term} · #{row.index} · {row.size} B{" "}
                  {row.delta !== undefined && `(Δ ${row.delta} B)`}
                </p>
              ))}
            </div>
          </details>
          {state.controls && (
            <details className="py-4">
              <summary className="cursor-pointer font-medium">
                WAL inspector
              </summary>
              <WalCheck />
            </details>
          )}
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Incident timeline
            </summary>
            <div className="pt-4">
              <IncidentTimeline events={events} />
            </div>
          </details>
          {state.controls && (
            <details className="py-4">
              <summary className="cursor-pointer font-medium">Clusters</summary>
              <ClusterList />
            </details>
          )}
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Benchmark comparison
            </summary>
            <div className="pt-4">
              <BenchmarkComparison />
            </div>
          </details>
          <details className="py-4">
            <summary className="cursor-pointer font-medium">
              Seeded Raft simulator
            </summary>
            <Simulation />
          </details>
        </div>
      )}
    </section>
  );
}

function useInspection<T>(path: string) {
  const [results, setResults] = useState<T[]>([]);
  const [status, setStatus] = useState("");
  async function check() {
    setStatus("Checking");
    setResults([]);
    try {
      const response = await fetch(path);
      if (!response.ok) throw new Error();
      setResults(await response.json());
      setStatus(`Checked at ${new Date().toLocaleTimeString()}`);
    } catch {
      setStatus("Inspection failed");
    }
  }
  return { results, status, check };
}

function SnapshotCheck() {
  const { results, status, check } = useInspection<{
    nodeId: string;
    status: string;
    index?: number;
    term?: number;
    size?: number;
  }>("/api/snapshots");
  return (
    <div className="space-y-2">
      <Button
        size="sm"
        onClick={() => void check()}
        disabled={status === "Checking"}
      >
        Verify latest files
      </Button>
      <p role="status">{status}</p>
      {results.map((r) => (
        <p key={r.nodeId} className="mono">
          {r.nodeId} · {r.status}{" "}
          {r.index !== undefined &&
            `· T${r.term} · #${r.index} · ${r.size} encoded bytes`}
        </p>
      ))}
    </div>
  );
}

function WalCheck() {
  const { results, status, check } = useInspection<{
    nodeId: string;
    status: string;
    report?: {
      records: number;
      segments: number;
      bytes: number;
      tail: { index: number; term: number; sequence: number; type: string }[];
    };
  }>("/api/wal");
  return (
    <div className="mt-4 space-y-3">
      <Button
        size="sm"
        onClick={() => void check()}
        disabled={status === "Checking"}
      >
        Read segments
      </Button>
      <p role="status">{status}</p>
      {results.map(({ nodeId, status: health, report }) => (
        <details key={nodeId}>
          <summary className="cursor-pointer">
            {nodeId} · {health}{" "}
            {report &&
              `· ${report.records} records · ${report.segments} segments · ${report.bytes} B`}
          </summary>
          {report?.tail.map((r) => (
            <p className="mono my-1" key={r.sequence}>
              {r.sequence} · {r.type} · T{r.term} · #{r.index}
            </p>
          ))}
        </details>
      ))}
    </div>
  );
}

function IncidentTimeline({ events }: { events: ObservatoryEvent[] }) {
  const rows = incidentTimeline(events);
  if (!rows.length) return <p>No incidents or transitions retained.</p>;
  return (
    <ol className="max-h-80 overflow-y-auto space-y-3">
      {rows.map(({ event, count }) => (
        <li key={event.id} className="border-l pl-3">
          <span className="mono text-primary">
            #{event.id} · {new Date(event.time).toLocaleTimeString()} ·{" "}
            {event.time - rows[0].event.time} ms
          </span>
          <p className="break-words">
            {event.nodeId} · {describeEvent(event)} {count > 1 && `× ${count}`}
          </p>
        </li>
      ))}
    </ol>
  );
}

function ClusterList() {
  const { results, status, check } = useInspection<{
    url: string;
    clusterId?: string;
    status: string;
    running?: number;
    total?: number;
    commit?: number;
    leaders?: string;
  }>("/api/clusters");
  return (
    <div className="pt-4 space-y-3">
      <Button
        size="sm"
        onClick={() => void check()}
        disabled={status === "Checking"}
      >
        Refresh clusters
      </Button>
      <p role="status">{status}</p>
      {results.map((r) => (
        <p key={r.url}>
          <a
            className="text-primary underline"
            href={r.url}
            target="_blank"
            rel="noreferrer"
          >
            {r.clusterId ?? r.url}
          </a>
          {" · "}
          {r.status}{" "}
          {r.clusterId &&
            `· ${r.running}/${r.total} running · #${r.commit} · Leaders ${r.leaders || "none"}`}
        </p>
      ))}
    </div>
  );
}

function BenchmarkComparison() {
  const [report, setReport] = useState<ReturnType<typeof compareBenchmarks>>();
  const [error, setError] = useState("");
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        setError("");
        setReport(undefined);
        try {
          const files = ["baseline", "candidate"].map(
            (k) => data.get(k) as File,
          );
          if (files.some((file) => file.size > 65536))
            throw new Error("Maximum report size is 64 KiB");
          setReport(
            compareBenchmarks(await files[0].text(), await files[1].text()),
          );
        } catch (err) {
          setError(
            err instanceof SyntaxError ? "Expected JSON reports" : String(err),
          );
        }
      }}
    >
      <div className="flex flex-wrap gap-3 items-center">
        {["baseline", "candidate"].map((k) => (
          <label key={k} className="capitalize">
            {k}
            <input
              required
              type="file"
              name={k}
              accept=".json"
              className="block mt-2 max-w-full"
            />
          </label>
        ))}
        <Button size="sm" type="submit">
          Compare
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {report && (
        <div className="overflow-auto">
          <table className="w-full mono text-left">
            <thead>
              <tr>
                <th>Metric</th>
                <th>{report.left}</th>
                <th>{report.right}</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((r) => (
                <tr key={r.key}>
                  <th className="py-2">{r.key}</th>
                  <td>{r.before.toFixed(2)}</td>
                  <td>{r.after.toFixed(2)}</td>
                  <td>{r.change === null ? "—" : `${r.change.toFixed(1)}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </form>
  );
}

function Simulation() {
  const [frames, setFrames] = useState<ReturnType<typeof simulate>>([]);
  const [index, select] = useState(0);
  const frame = frames[index];
  return (
    <div className="mt-4 space-y-3">
      <p className="text-muted-foreground">
        Isolated three-voter model · virtual ticks · no live changes
      </p>
      <form
        className="flex flex-wrap gap-3 items-end"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setFrames(
            simulate({
              seed: Number(data.get("Seed")),
              steps: Number(data.get("Ticks")),
              maxDelay: Number(data.get("Max delay")),
              loss: Number(data.get("Loss %")),
              reverseTies: data.has("reverse"),
            }),
          );
          select(0);
        }}
      >
        {(
          [
            ["Seed", 0, 4294967295, 42],
            ["Ticks", 1, 500, 120],
            ["Max delay", 1, 30, 3],
            ["Loss %", 0, 100, 10],
          ] as const
        ).map(([name, min, max, value]) => (
          <label key={name}>
            {name}
            <input
              className="block rounded border bg-background p-2 mt-1 w-28"
              type="number"
              name={name}
              defaultValue={value}
              min={min}
              max={max}
              required
            />
          </label>
        ))}
        <label>
          <input name="reverse" type="checkbox" /> Reverse ties
        </label>
        <Button size="sm">Run model</Button>
      </form>
      {frame && (
        <>
          <label className="flex gap-4">
            Tick {frame.time} / {frames.length}
            <input
              aria-label="Simulation tick"
              className="flex-1 accent-primary"
              type="range"
              min={0}
              max={frames.length - 1}
              value={index}
              onChange={(e) => select(e.target.valueAsNumber)}
            />
          </label>
          <p>{frame.events.join(" · ") || "No delivery or transition"}</p>
          {frame.nodes.map((n, id) => (
            <p key={id} className="mono break-words">
              Node {id} · {n.online ? n.role : "offline"}{" "}
              {id === frame.isolated ? "(isolated)" : ""} · T{n.term} ·
              committed #{n.commit} · [{n.log.join(", ")}]
            </p>
          ))}
          <p role="status">
            {frame.issues.join(", ") || "No violation through this tick"}
          </p>
        </>
      )}
    </div>
  );
}
