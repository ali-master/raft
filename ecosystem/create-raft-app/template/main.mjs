import { Buffer } from "node:buffer";
import { mkdirSync } from "node:fs";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { RaftEngine, RaftNode, SQLiteStorage, TcpTransport } from "@usex/raft";

async function start() {
  mkdirSync("./data", { recursive: true });
  const db = new DatabaseSync("./data/node.db");
  try {
    const config = RaftEngine.createDefaultConfiguration("local", "example");
    config.peers = ["local"];
    config.storage = new SQLiteStorage({ query: (sql) => db.prepare(sql) });
    config.transport = new TcpTransport("local", {
      local: { host: "127.0.0.1", port: 0 },
    });
    config.persistence.dataDir = "./data";
    let value = 0;
    const node = new RaftNode(config, {
      async apply(delta) {
        value += delta;
      },
      async getSnapshotData() {
        return Buffer.from(String(value));
      },
      async applySnapshot(bytes) {
        value = Number(bytes.toString());
      },
    });
    try {
      await node.start();
      await node.forceElection();
      await node.appendLog(1);
      process.stdout.write(`Counter = ${await node.read(() => value)}\n`);
    } finally {
      await node.stop();
    }
  } finally {
    db.close();
  }
}
void start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
