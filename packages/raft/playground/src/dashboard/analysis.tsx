import { useState } from "react";
import type { DashboardState } from "./server";
import type { ObservatoryEvent } from "./journal";
import { electionSteps, describeEvent } from "./model";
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
  events,
}: {
  state: DashboardState;
  events: ObservatoryEvent[];
}) {
  return (
    <section
      aria-label="Cluster analysis"
      className="mb-5 divide-y rounded-xl border px-4 text-xs"
    >
      <details className="py-4">
        <summary className="cursor-pointer font-medium">
          Election replay
        </summary>
        <div className="pt-4">
          <ElectionReplay events={events} />
        </div>
      </details>
    </section>
  );
}
