import type { RaftStorage } from "../types";

export class MemoryStorage implements RaftStorage {
  private readonly data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async del(...keys: string[]) {
    for (const key of keys) this.data.delete(key);
  }
  async keys(pattern: string) {
    if (!pattern.endsWith("*")) throw new Error("Expected a trailing wildcard");
    const prefix = pattern.slice(0, -1);
    return [...this.data.keys()].filter((k) => k.startsWith(prefix));
  }
}
