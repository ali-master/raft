import { createMiddleware } from "hono/factory";
import type { RaftNode } from "@usex/raft";

export function raft<T>(node: RaftNode<T>) {
  return createMiddleware<{ Variables: { raft: RaftNode<T> } }>(
    async (context, next) => {
      context.set("raft", node);
      await next();
    },
  );
}
