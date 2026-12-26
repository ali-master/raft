import { Elysia } from "elysia";
import type { RaftNode } from "@usex/raft";

export function raft<T>(node: RaftNode<T>) {
  return new Elysia().decorate("raft", node);
}
