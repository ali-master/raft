import type {
  ServerUnaryCall,
  ServerCredentials,
  Server,
  sendUnaryData,
  Client,
  ChannelCredentials,
} from "@grpc/grpc-js";
import type { RaftTransport, RaftRequest, RaftReceiver } from "../types";
import type { TcpEndpoint } from "./tcp-transport";
import {
  
  parseRequest,
  parseReply,
  jsonCodec,
  encodeRpc
} from "./wire";
import type {WireCodec} from "./wire";

export const grpcSchema =
  'syntax = "proto3"; package raft; message Frame { bytes data = 1; } service Transport { rpc Exchange(Frame) returns (Frame); }';
const path = "/raft.Transport/Exchange";
const address = ({ host, port }: TcpEndpoint) =>
  `${host.includes(":") ? `[${  host  }]` : host  }:${  port}`;
export class GrpcTransport implements RaftTransport {
  private server: Server | undefined;
  private readonly clients = new Map<string, Client>();
  private bound: number | undefined;
  get port() {
    return this.bound;
  }
  private serialize!: (value: Buffer) => Buffer;
  private deserialize!: (bytes: Buffer) => Buffer;
  constructor(
    private readonly id: string,
    private readonly endpoints: Record<string, TcpEndpoint>,
    private readonly limit = 16 * 1024 * 1024,
    private readonly codec: WireCodec = jsonCodec,
    private readonly tls?: {
      client: ChannelCredentials;
      server: ServerCredentials;
    },
  ) {
    if (
      !Object.hasOwn(endpoints, id) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 0x7ffffff0
    )
      throw new Error("Invalid gRPC configuration");
  }
  private options() {
    return {
      "grpc.max_receive_message_length": this.limit + 6,
      "grpc.max_send_message_length": this.limit + 6,
    };
  }
  async start(receive: RaftReceiver) {
    const [grpc, { default: protobuf }] = await Promise.all([
      import("@grpc/grpc-js"),
      import("protobufjs"),
    ]);
    if (this.server) throw new Error("gRPC already listening");
    const frame = protobuf.parse(grpcSchema).root.lookupType("raft.Frame");
    this.serialize = (data) => Buffer.from(frame.encode({ data }).finish());
    this.deserialize = (bytes) => {
      const { data } = frame.decode(bytes) as unknown as { data: Uint8Array };
      if (!data?.length || data.length > this.limit)
        throw new Error("Invalid gRPC frame");
      return Buffer.from(data);
    };
    const server = new grpc.Server(this.options());
    server.addService(
      {
        Exchange: {
          path,
          requestStream: false,
          responseStream: false,
          requestSerialize: this.serialize,
          responseSerialize: this.serialize,
          requestDeserialize: this.deserialize,
          responseDeserialize: this.deserialize,
        },
      },
      {
        Exchange: async (
          call: ServerUnaryCall<Buffer, Buffer>,
          done: sendUnaryData<Buffer>,
        ) => {
          try {
            const req = parseRequest(
              this.codec.decode(call.request, this.limit),
            );
            if (!Object.hasOwn(this.endpoints, req.from) || req.to !== this.id)
              throw new Error("Unknown peer");
            const result = await receive(req);
            done(null, encodeRpc(result, this.limit, this.codec));
          } catch {
            done({
              code: grpc.status.INVALID_ARGUMENT,
              message: "RPC rejected",
            });
          }
        },
      },
    );
    this.server = server;
    try {
      this.bound = await new Promise<number>((resolve, reject) =>
        server.bindAsync(
          address(this.endpoints[this.id]!),
          this.tls?.server ?? grpc.ServerCredentials.createInsecure(),
          (err, port) => (err ? reject(err) : resolve(port)),
        ),
      );
    } catch (err) {
      await this.stop();
      throw err;
    }
  }
  async request(message: RaftRequest, signal: AbortSignal) {
    const grpc = await import("@grpc/grpc-js");
    signal.throwIfAborted();
    if (
      !this.bound ||
      message.from !== this.id ||
      !Object.hasOwn(this.endpoints, message.to)
    )
      throw new Error("Unknown or stopped gRPC peer");
    let client = this.clients.get(message.to);
    if (!client) {
      client = new grpc.Client(
        address(this.endpoints[message.to]!),
        this.tls?.client ?? grpc.credentials.createInsecure(),
        this.options(),
      );
      this.clients.set(message.to, client);
    }
    const frame = encodeRpc(message, this.limit, this.codec);
    let cancel: () => void;
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const call = client.makeUnaryRequest(
        path,
        this.serialize,
        this.deserialize,
        frame,
        (error, value) => {
          if (error || !value)
            reject(error ?? new Error("Missing gRPC response"));
          else resolve(value);
        },
      );
      cancel = () => call.cancel();
      signal.addEventListener("abort", cancel, { once: true });
    }).finally(() => signal.removeEventListener("abort", cancel));
    return parseReply(this.codec.decode(raw, this.limit), message);
  }
  async stop() {
    this.bound = undefined;
    this.server?.forceShutdown();
    this.server = undefined;
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}
