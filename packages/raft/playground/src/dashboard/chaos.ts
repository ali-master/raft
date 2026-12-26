export const scenarios = {
  rolling: [
    "Rolling restart",
    "Recreate one voter at a time and hand off leadership. Requires a healthy cluster.",
  ],
  restart: [
    "Restart during replication",
    "Append one increment and restart a follower when the leader sends entries.",
  ],
  redis: [
    "Interrupt Redis",
    "Fail commands on playground Redis clients for 10 seconds. Writes can have uncertain outcomes.",
  ],
  corrupt: [
    "Corrupt snapshot copy",
    "Verify a bit flip on an in-memory copy of the leader snapshot. Create a snapshot first.",
  ],
  slow: ["Slow disk", "Add 150 ms to application WAL writes for 10 seconds."],
  full: [
    "Fill disk",
    "Reject application WAL writes with ENOSPC for 10 seconds. Try appending an entry.",
  ],
  loss: ["Drop RPCs", "Drop about 30% of outgoing RPCs for 10 seconds."],
  jitter: [
    "Delay RPCs",
    "Add 50–250 ms of random latency to each outbound RPC for 10 seconds.",
  ],
  "stop-pair": [
    "Stop two nodes",
    "Stop two running followers concurrently. Three-node clusters will lose quorum.",
  ],
  "isolate-leader": [
    "Isolate leader",
    "Split the running cluster into a minority containing the leader and a majority.",
  ],
};

export function leaderPartition(ids: string[], leader?: string) {
  if (!leader || !ids.includes(leader)) throw new Error("No running leader");
  if (ids.length < 3)
    throw new Error("At least three running nodes are needed for a minority");
  const peers = [leader, ...ids.filter((id) => id !== leader)];
  const split = Math.floor((peers.length - 1) / 2);
  return [peers.slice(0, split), peers.slice(split)] as const;
}

export async function stopPair(
  followers: string[],
  stop: (id: string) => Promise<void>,
) {
  if (followers.length < 2) throw new Error("Two running followers required");
  const results = await Promise.allSettled(followers.slice(0, 2).map(stop));
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

type Fault = "redis" | "slow" | "full" | "loss" | "jitter";

export class PlaygroundFaults {
  private until = 0;
  private mode?: Fault;
  constructor(
    private now = Date.now,
    private random = Math.random,
  ) {}
  inject(mode: Fault) {
    this.mode = mode;
    this.until = this.now() + 10_000;
  }
  clear() {
    this.until = 0;
  }
  get active() {
    return this.now() < this.until ? this.mode : undefined;
  }
  wrapWal(wal: {
    appendLogEntry: (entry: { commandType: string }) => Promise<void>;
  }) {
    const append = wal.appendLogEntry.bind(wal);
    wal.appendLogEntry = async (entry) => {
      if (entry.commandType === "APPLICATION" && this.active === "full")
        throw Object.assign(new Error("ENOSPC simulated disk full"), {
          code: "ENOSPC",
        });
      if (entry.commandType === "APPLICATION" && this.active === "slow")
        await Bun.sleep(150);
      return append(entry);
    };
  }
  rejectRedis(command: string) {
    return this.active === "redis" && command !== "quit";
  }
  drop() {
    return this.active === "loss" && this.random() < 0.3;
  }
  delay() {
    return this.active === "jitter" ? 50 + Math.floor(this.random() * 201) : 0;
  }
}
