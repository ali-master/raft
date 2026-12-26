import { DatabaseSync } from "node:sqlite";
import { SQLiteStorage } from "@usex/raft";
export { SQLiteStorage };

export function sqlite(path: string) {
  const db = new DatabaseSync(path);
  try {
    const storage = new SQLiteStorage({ query: (sql) => db.prepare(sql) });
    return Object.assign(storage, { close: () => db.close() });
  } catch (error) {
    db.close();
    throw error;
  }
}
