import { CronJob } from "cron";
import { RaftState } from "@usex/raft";
import type { RaftNode, CoordinationStateMachine } from "@usex/raft";
export { CoordinationStateMachine } from "@usex/raft";
export function schedule(
  node: RaftNode,
  machine: CoordinationStateMachine,
  options: {
    name: string;
    expression: string;
    timeZone?: string;
    work: (slot: number) => Promise<void>;
    onError: (error: unknown) => void;
  },
) {
  if (!options.name.trim()) throw new TypeError("Job name required");
  let slot: number;
  const job = CronJob.from({
    cronTime: options.expression,
    timeZone: options.timeZone ?? "UTC",
    waitForCompletion: true,
    errorHandler: options.onError,
    onTick: async () => {
      const current = slot;
      try {
        if (node.isRunning() && node.getState() === RaftState.LEADER)
          await machine.runScheduled(node, options.name, current, () =>
            options.work(current),
          );
      } finally {
        slot = job.nextDate().toMillis();
      }
    },
  });
  slot = job.nextDate().toMillis();
  job.start();
  return () => job.stop();
}
