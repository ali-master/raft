/** Caller-owned persistence for Raft hard state and log entries. */
export interface RaftStorage {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<unknown>;
  del: (...keys: string[]) => Promise<unknown>;
  /** Enumerate matching log keys. Only the final asterisk is a wildcard. */
  keys: (pattern: string) => Promise<string[]>;
}
