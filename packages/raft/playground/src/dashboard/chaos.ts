export const scenarios = {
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
