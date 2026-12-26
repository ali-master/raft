import { createServer, createConnection } from "node:net";
import type { Socket, Server } from "node:net";
import { RaftCommandType } from "../types";
import { calculateChecksum } from "../utils/checksum";
import { MessageType } from "../constants";
import type {
  RaftTransport,
  RaftRequest,
  RaftReply,
  RaftReceiver,
} from "../types";

export interface TcpEndpoint {
  host: string;
  port: number;
}

function encode(value: RaftRequest | RaftReply, limit: number) {
  const body = Buffer.from(
    JSON.stringify(
      "type" in value && value.type === MessageType.INSTALL_SNAPSHOT
        ? {
            ...value,
            payload: {
              ...value.payload,
              data: value.payload.data.toString("base64"),
            },
          }
        : value,
    ),
  );
  if (body.length > limit) throw new Error("Raft frame too large");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

function receiveFrame(socket: Socket, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const header = Buffer.alloc(4);
    let offset = 0;
    let body: Buffer | undefined;
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("Incomplete Raft frame")));
    socket.on("data", function read(chunk: Buffer) {
      if (!body) {
        const used = chunk.copy(header, offset);
        offset += used;
        if (offset < 4) return;
        const length = header.readUInt32BE();
        if (!length || length > limit) {
          socket.destroy(new Error("Invalid Raft frame size"));
          return;
        }
        body = Buffer.alloc(length);
        offset = 0;
        chunk = chunk.subarray(used);
      }
      if (offset + chunk.length > body.length) {
        socket.destroy(new Error("Unexpected data after Raft frame"));
        return;
      }
      offset += chunk.copy(body, offset);
      if (offset === body.length) {
        socket.off("data", read);
        try {
          resolve(JSON.parse(body.toString("utf8")));
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

function parseRequest(raw: unknown): RaftRequest {
  const request = raw as RaftRequest;
  const payload = request?.payload;
  const index = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !payload ||
    !index(payload.term) ||
    typeof request.from !== "string" ||
    !request.from ||
    ("leaderId" in payload ? payload.leaderId : payload.candidateId) !==
      request.from
  )
    throw new Error("Invalid RPC sender");
  switch (request.type) {
    case MessageType.VOTE_REQUEST:
    case MessageType.PRE_VOTE_REQUEST:
      if (
        index(request.payload.lastLogTerm) &&
        index(request.payload.lastLogIndex)
      )
        return request;
      break;
    case MessageType.APPEND_ENTRIES: {
      const { entries, prevLogIndex, prevLogTerm, leaderCommit } =
        request.payload;
      if (
        !index(prevLogIndex) ||
        !index(prevLogTerm) ||
        !index(leaderCommit) ||
        !Array.isArray(entries)
      )
        break;
      for (const [i, entry] of entries.entries()) {
        if (
          !entry ||
          entry.index !== prevLogIndex + i + 1 ||
          !index(entry.term) ||
          entry.term > payload.term ||
          !Object.values(RaftCommandType).includes(entry.commandType) ||
          entry.commandPayload === undefined ||
          entry.checksum !== calculateChecksum(entry.commandPayload)
        )
          throw new Error("Invalid log entry");
        entry.timestamp = new Date(entry.timestamp);
        if (!Number.isFinite(entry.timestamp.valueOf()))
          throw new Error("Invalid log timestamp");
      }
      return request;
    }
    case MessageType.INSTALL_SNAPSHOT: {
      const data: unknown = request.payload.data;
      if (
        typeof data !== "string" ||
        !index(request.payload.offset) ||
        !index(request.payload.lastIncludedTerm) ||
        !index(request.payload.lastIncludedIndex) ||
        typeof request.payload.done !== "boolean"
      )
        break;
      request.payload.data = Buffer.from(data, "base64");
      if (request.payload.data.toString("base64") !== data) break;
      return request;
    }
    case MessageType.TIMEOUT_NOW_REQUEST:
      return request;
  }
  throw new Error("Invalid Raft RPC");
}

export class TcpTransport implements RaftTransport {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  constructor(
    private readonly id: string,
    private readonly endpoints: Record<string, TcpEndpoint>,
    private readonly maxFrameBytes = 16 * 1024 * 1024,
  ) {
    if (
      !Object.hasOwn(endpoints, id) ||
      Object.values(endpoints).some(
        (address) =>
          !address.host ||
          !Number.isInteger(address.port) ||
          address.port < 0 ||
          address.port > 65535,
      ) ||
      !Number.isSafeInteger(maxFrameBytes) ||
      maxFrameBytes < 1 ||
      maxFrameBytes > 0xffffffff
    )
      throw new Error("Invalid TCP configuration");
  }
  get port(): number | undefined {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }
  private track(socket: Socket) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.setTimeout(30000, () => socket.destroy());
    return socket;
  }
  async start(receive: RaftReceiver) {
    if (this.server) throw new Error("TCP listener already started");
    const server = createServer((socket) => {
      void receiveFrame(this.track(socket), this.maxFrameBytes)
        .then((raw) => {
          const request = parseRequest(raw);
          if (
            !Object.hasOwn(this.endpoints, request.from) ||
            request.to !== this.id
          )
            throw new Error("Unknown TCP peer");
          return receive(request);
        })
        .then((reply) => socket.end(encode(reply, this.maxFrameBytes)))
        .catch(() => socket.destroy());
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.endpoints[this.id]!, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }
  async request(message: RaftRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      !this.server?.listening ||
      message.from !== this.id ||
      !Object.hasOwn(this.endpoints, message.to)
    )
      throw new Error("Unknown or stopped TCP peer");
    const bytes = encode(message, this.maxFrameBytes);
    const socket = this.track(createConnection(this.endpoints[message.to]!));
    const abort = () => socket.destroy();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const response = receiveFrame(socket, this.maxFrameBytes);
      socket.write(bytes);
      const reply = (await response) as RaftReply;
      if (
        !Number.isSafeInteger(reply?.term) ||
        reply.term < 0 ||
        ([MessageType.VOTE_REQUEST, MessageType.PRE_VOTE_REQUEST].includes(
          message.type,
        ) &&
          (!("voteGranted" in reply) ||
            typeof reply.voteGranted !== "boolean")) ||
        (message.type === MessageType.APPEND_ENTRIES &&
          (!("success" in reply) ||
            typeof reply.success !== "boolean" ||
            !Number.isSafeInteger(reply.lastLogIndex) ||
            reply.lastLogIndex < 0))
      )
        throw new Error("Invalid TCP reply");
      return reply;
    } finally {
      signal.removeEventListener("abort", abort);
      socket.destroy();
    }
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    if (server?.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
