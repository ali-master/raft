import type { RaftStorage } from "../types";

interface LevelDatabase {
  get: (key: string) => Promise<string | undefined>;
  put: (key: string, value: string, options: { sync: true }) => Promise<void>;
  batch: (
    operations: Array<{ type: "del"; key: string }>,
    options: { sync: true },
  ) => Promise<void>;
  keys: (range: { gte: string }) => AsyncIterable<string>;
}

export class LevelStorage implements RaftStorage {
  constructor(private readonly db: LevelDatabase) {}
  async get(key: string) {
    return (await this.db.get(key)) ?? null;
  }
  async set(key: string, value: string) {
    await this.db.put(key, value, { sync: true });
  }
  async del(...keys: string[]) {
    if (keys.length)
      await this.db.batch(
        keys.map((key) => ({ type: "del", key })),
        { sync: true },
      );
  }
  async keys(pattern: string) {
    if (!pattern.endsWith("*")) throw new Error("Expected a trailing wildcard");
    const prefix = pattern.slice(0, -1);
    const matches: string[] = [];
    for await (const key of this.db.keys({ gte: prefix })) {
      if (!key.startsWith(prefix)) break;
      matches.push(key);
    }
    return matches;
  }
}
