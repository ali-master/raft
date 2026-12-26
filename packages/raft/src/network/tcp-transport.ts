import {
  createServer as createTlsServer,
  connect as connectTls,
} from "node:tls";
import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { createServer, createConnection } from "node:net";
import type { Socket, Server } from "node:net";
import { parseRequest, parseReply, jsonCodec, encodeRpc } from "./wire";
import type { WireCodec } from "./wire";
import type {
  RaftTransport,
  RaftRequest,
  RaftReply,
  RaftReceiver,
} from "../types";

export interface TcpTls {
  ca: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
  identities?: Readonly<Record<string, string>>;
}

export interface TcpEndpoint {
  host: string;
  port: number;
}

function encode(
  value: RaftRequest | RaftReply,
  limit: number,
  codec: WireCodec,
) {
  const body = encodeRpc(value, limit, codec);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

function receiveFrame(
  socket: Socket,
  limit: number,
  codec: WireCodec,
): Promise<unknown> {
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
          resolve(codec.decode(body, limit));
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

export class TcpTransport implements RaftTransport {
  private server: Server | undefined;
  private readonly pins = new Map<string, string>();
  private readonly sockets = new Set<Socket>();
  constructor(
    private readonly id: string,
    private readonly endpoints: Record<string, TcpEndpoint>,
    private readonly maxFrameBytes = 16 * 1024 * 1024,
    private readonly codec: WireCodec = jsonCodec,
    private readonly tls?: TcpTls,
  ) {
    if (
      (tls !== undefined &&
        (!tls?.ca?.length || !tls.cert?.length || !tls.key?.length)) ||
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
    if (tls?.identities !== undefined) {
      for (const peer of Object.keys(endpoints)) {
        const pin = tls.identities[peer];
        if (
          typeof pin !== "string" ||
          !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(pin)
        )
          throw new Error("Invalid peer certificate fingerprint");
        this.pins.set(peer, pin.toUpperCase());
      }
      if (
        new Set(this.pins.values()).size !== this.pins.size ||
        new X509Certificate(tls.cert).fingerprint256 !== this.pins.get(id)
      )
        throw new Error("Duplicate or mismatched node identity");
    }
  }

  private verifyIdentity(socket: Socket, id: string) {
    if (!this.pins.size) return;
    const certificate = (socket as TLSSocket).getPeerCertificate();
    if (
      !certificate?.raw ||
      new X509Certificate(certificate.raw).fingerprint256 !== this.pins.get(id)
    )
      throw new Error("Unexpected Raft node identity");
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
    const accept = (socket: Socket) => {
      void receiveFrame(this.track(socket), this.maxFrameBytes, this.codec)
        .then((raw) => {
          const request = parseRequest(raw);
          if (
            !Object.hasOwn(this.endpoints, request.from) ||
            request.to !== this.id
          )
            throw new Error("Unknown TCP peer");
          this.verifyIdentity(socket, request.from);
          return receive(request);
        })
        .then((reply) =>
          socket.end(encode(reply, this.maxFrameBytes, this.codec)),
        )
        .catch(() => socket.destroy());
    };
    const server = this.tls
      ? createTlsServer(
          {
            ca: this.tls.ca,
            key: this.tls.key,
            cert: this.tls.cert,
            requestCert: true,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
            handshakeTimeout: 5000,
          },
          (socket) => {
            if (!socket.authorized) {
              socket.destroy();
              return;
            }
            accept(socket);
          },
        )
      : createServer(accept);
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
    const bytes = encode(message, this.maxFrameBytes, this.codec);
    const { host, port } = this.endpoints[message.to]!;
    const socket = this.track(
      this.tls
        ? connectTls({
            host,
            port,
            ca: this.tls.ca,
            key: this.tls.key,
            cert: this.tls.cert,
            minVersion: "TLSv1.2",
            rejectUnauthorized: true,
          })
        : createConnection({ host, port }),
    );
    const abort = () => socket.destroy();
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (this.pins.size) {
        await new Promise<void>((resolve, reject) => {
          socket.once("error", reject);
          socket.once("close", () =>
            reject(new Error("Peer disconnected during TLS handshake")),
          );
          socket.once("secureConnect", () => resolve());
        });
        this.verifyIdentity(socket, message.to);
      }
      const response = receiveFrame(socket, this.maxFrameBytes, this.codec);
      socket.write(bytes);

      return parseReply(await response, message);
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
