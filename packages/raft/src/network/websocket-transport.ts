import { WebSocketServer, WebSocket } from "ws";
import { once } from "node:events";
import type {
  RaftTransport,
  RaftRequest,
  RaftReply,
  RaftReceiver,
} from "../types";
import type { TcpEndpoint } from "./tcp-transport";
import {
  
  parseRequest,
  parseReply,
  jsonCodec,
  encodeRpc
} from "./wire";
import type {WireCodec} from "./wire";

export class WebSocketTransport implements RaftTransport {
  private server: WebSocketServer | undefined;
  private readonly active = new Set<WebSocket>();
  constructor(
    private readonly id: string,
    private readonly endpoints: Record<string, TcpEndpoint>,
    private readonly limit = 16 * 1024 * 1024,
    private readonly codec: WireCodec = jsonCodec,
  ) {
    if (
      !Object.hasOwn(endpoints, id) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 0x7fffffff
    )
      throw new Error("Invalid WebSocket configuration");
  }
  get port() {
    const address = this.server?.address();
    return address && typeof address !== "string" ? address.port : undefined;
  }
  async start(receive: RaftReceiver) {
    if (this.server) throw new Error("Already listening");
    const { host, port } = this.endpoints[this.id]!;
    const server = new WebSocketServer({
      host,
      port,
      maxPayload: this.limit,
      perMessageDeflate: false,
    });
    this.server = server;
    server.on("connection", (socket) => {
      const timer = setTimeout(() => socket.terminate(), 30000);
      socket.once("close", () => clearTimeout(timer));
      socket.on("error", () => socket.terminate());
      socket.once("message", async (data, binary) => {
        try {
          if (!binary || !Buffer.isBuffer(data) || data.length > this.limit)
            throw new Error("Invalid RPC frame");
          const req = parseRequest(this.codec.decode(data, this.limit));
          if (!Object.hasOwn(this.endpoints, req.from) || req.to !== this.id)
            throw new Error("Unknown peer");
          socket.send(encodeRpc(await receive(req), this.limit, this.codec));
          socket.close();
        } catch {
          socket.terminate();
        }
      });
    });
    try {
      await once(server, "listening");
    } catch (error) {
      this.server = undefined;
      throw error;
    }
  }
  async request(message: RaftRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      !this.server ||
      message.from !== this.id ||
      !Object.hasOwn(this.endpoints, message.to)
    )
      throw new Error("Unknown or stopped peer");
    const { host, port } = this.endpoints[message.to]!;
    const frame = encodeRpc(message, this.limit, this.codec);
    if (
      !host ||
      /[\s/@?#]/.test(host) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      throw new Error("Invalid WebSocket endpoint");
    const url = new URL(
      `ws://${  host.includes(":") ? `[${  host  }]` : host  }:${  port}`,
    );
    const socket = new WebSocket(url, {
      maxPayload: this.limit,
      perMessageDeflate: false,
    });
    this.active.add(socket);
    const cancel = () => socket.terminate();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await new Promise<RaftReply>((resolve, reject) => {
        socket.on("error", reject);
        socket.once("close", () => reject(new Error("WebSocket closed")));
        socket.once("open", () => socket.send(frame));
        socket.once("message", (data, binary) => {
          try {
            if (!binary || !Buffer.isBuffer(data) || data.length > this.limit)
              throw new Error("Invalid RPC frame");
            resolve(parseReply(this.codec.decode(data, this.limit), message));
          } catch (e) {
            reject(e);
          }
        });
      });
    } finally {
      signal.removeEventListener("abort", cancel);
      socket.terminate();
      this.active.delete(socket);
    }
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.active) socket.terminate();
    if (!server) return;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
