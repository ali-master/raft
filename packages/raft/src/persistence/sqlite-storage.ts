import type { RaftStorage } from "../types";

// Structural subset keeps the core importable outside Bun.
interface SQLiteConnection {
  query: (sql: string) => {
    run: (...bindings: string[]) => unknown;
    get: (...bindings: string[]) => unknown;
    all: (...bindings: string[]) => unknown[];
  };
}

export class SQLiteStorage implements RaftStorage {
  constructor(private readonly db: SQLiteConnection) {
    db.query(
      "CREATE TABLE IF NOT EXISTS raft_storage (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
    ).run();
  }

  async get(key: string) {
    const row = this.db
      .query("SELECT value FROM raft_storage WHERE key = ?")
      .get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  async set(key: string, value: string) {
    this.db
      .query(
        "INSERT INTO raft_storage (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, value);
  }

  async del(...keys: string[]) {
    if (keys.length)
      this.db
        .query(
          "DELETE FROM raft_storage WHERE key IN (SELECT value FROM json_each(?))",
        )
        .run(JSON.stringify(keys));
  }

  async keys(pattern: string) {
    if (!pattern.endsWith("*")) throw new Error("Expected a trailing wildcard");
    const prefix = pattern.slice(0, -1);
    const rows = this.db
      .query("SELECT key FROM raft_storage WHERE substr(key,1,length(?)) = ?")
      .all(prefix, prefix) as { key: string }[];
    return rows.map((row) => row.key);
  }
}
