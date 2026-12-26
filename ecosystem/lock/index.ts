import type { RaftNode, CoordinationStateMachine } from "@usex/raft";
export { CoordinationStateMachine } from "@usex/raft";

export async function withLock<T>(
  node: RaftNode,
  machine: CoordinationStateMachine,
  name: string,
  ttlMs: number,
  work: (token: number, expiresAt: number) => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  if (
    !name.trim() ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    !Number.isSafeInteger(expiresAt)
  )
    throw new RangeError("Invalid lock name or TTL");
  const key = `lock:${name}`;
  const token = await machine.submit(node, {
    op: "acquire",
    name: key,
    now,
    expiresAt,
    limit: 1,
  });
  if (token === null) throw new Error("Lock unavailable");
  const release = () =>
    machine.submit(node, { op: "release", name: key, token });
  let value: T;
  try {
    if (Date.now() >= expiresAt)
      throw new Error("Lock expired during acquisition");
    value = await work(token, expiresAt);
    if (Date.now() >= expiresAt) throw new Error("Lock expired during work");
  } catch (error) {
    await release().catch(() => null);
    throw error;
  }
  if ((await release()) === null) throw new Error("Lock no longer held");
  return value;
}
