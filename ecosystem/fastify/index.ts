import { fastifyPlugin } from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import type { RaftNode } from "@usex/raft";

export function raft<T>(node: RaftNode<T>) {
  return fastifyPlugin(
    async (app: FastifyInstance) => {
      app.decorate("raft", node);
    },
    { name: "usex-raft", fastify: "5.x" },
  );
}
