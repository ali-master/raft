import { rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  
  
  RaftNode,
  RaftEngine,
  MemoryStorage,
  LogLevel
} from "@usex/raft";
import type {StateMachine, RaftReceiver} from "@usex/raft";
import { RAFT_NODE } from "./constants";

export async function createRaftTestCluster<T>(
  factory: (id: string) => StateMachine<T>,
  count = 3,
) {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new RangeError("Invalid cluster size");
  const ids = Array.from({ length: count }, (_, i) => `test-${  i}`);
  const receivers = new Map<string, RaftReceiver>();
  const isolated = new Set<string>();
  const root = await mkdtemp(join(tmpdir(), "nest-raft-"));
  const nodes: RaftNode<T>[] = [];
  const close = async () => {
    const stopped = await Promise.allSettled(nodes.map((node) => node.stop()));
    await rm(root, { force: true, recursive: true });
    const failure = stopped.find((s) => s.status === "rejected");
    if (failure) throw failure.reason;
  };
  try {
    for (const id of ids) {
      const config = RaftEngine.createDefaultConfiguration(id, "test");
      config.peers = ids;
      config.electionTimeout = [5000, 10000];
      config.heartbeatInterval = 40;
      config.logging.level = LogLevel.ERROR;
      config.metrics.enablePrometheus = false;
      config.voting.enableWeighting = false;
      config.network.requestTimeout = 500;
      config.network.circuitBreakerTimeout = 100;
      config.persistence.dataDir = join(root, id);
      config.persistence.walEnabled = false;
      config.storage = new MemoryStorage();
      config.transport = {
        async start(receive) {
          receivers.set(id, receive);
        },
        async stop() {
          receivers.delete(id);
        },
        async request(request, signal) {
          signal.throwIfAborted();
          const receiver = receivers.get(request.to);
          if (!receiver || isolated.has(id) || isolated.has(request.to))
            throw new Error("Unreachable test peer");
          return receiver(request);
        },
      };
      const node = new RaftNode<T>(config, factory(id));
      nodes.push(node);
      await node.start();
    }
    await nodes[0]!.forceElection();
    await nodes[0]!.readIndex();
  } catch (error) {
    await close();
    throw error;
  }
  const at = (index: number) => {
    const node = nodes[index];
    if (!node) throw new RangeError("Unknown test peer");
    return node;
  };
  return {
    nodes,
    close,
    provider: (index = 0) => ({ provide: RAFT_NODE, useValue: at(index) }),
    isolate(index: number) {
      at(index);
      isolated.add(ids[index]!);
    },
    heal() {
      isolated.clear();
    },
  };
}
