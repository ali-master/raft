import {   createServer } from "node:net";
import type {Socket, Server} from "node:net";
import { once } from "node:events";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { KVStoreService } from "./kv-store.service";

const limit = 1024 * 1024;
const end = "\r\n";
const ok = `+OK${  end}`;
const error = `-ERR invalid or unsupported command${  end}`;
function bulk(text: string | null) {
  return text === null
    ? `$-1${  end}`
    : ["$", Buffer.byteLength(text), end, text, end].join("");
}
export function readFrame(data: Buffer) {
  let offset = 0;
  function length(marker: string, max: number) {
    const pos = data.indexOf(end, offset);
    if (pos === -1) {
      if (data.length - offset > 12) throw new Error("Overlong length");
      return;
    }
    const raw = data.toString("utf8", offset, pos);
    if (
      raw[0] !== marker ||
      !/^\d{1,8}$/.test(raw.slice(1)) ||
      Number(raw.slice(1)) > max
    )
      throw new Error("Invalid length");
    offset = pos + 2;
    return Number(raw.slice(1));
  }
  const count = length("*", 513);
  if (count === undefined) return;
  if (!count) throw new Error("Empty command");
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const size = length("$", limit);
    if (size === undefined) return;
    const stop = offset + size;
    if (stop + 2 > limit) throw new Error("Frame too large");
    if (data.length < stop + 2) return;
    if (data[stop] !== 13 || data[stop + 1] !== 10)
      throw new Error("Invalid terminator");
    args.push(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        data.subarray(offset, stop),
      ),
    );
    offset = stop + 2;
  }
  return { args, offset };
}
@Injectable()
export class RespServer {
  private server?: Server;
  private readonly clients = new Set<Socket>();
  constructor(
    private readonly kv: KVStoreService,
    private readonly config: ConfigService,
  ) {}
  get port() {
    const address = this.server?.address();
    return address && typeof address !== "string" ? address.port : undefined;
  }
  async onApplicationBootstrap() {
    const raw = this.config.get<string | number>("KV_RESP_PORT");
    if (raw === undefined) return;
    if (!/^\d+$/.test(String(raw)) || Number(raw) > 65535)
      throw new RangeError("Invalid KV_RESP_PORT");
    const server = createServer((socket) => {
      this.clients.add(socket);
      socket.setTimeout(30000, () => socket.destroy());
      socket.on("error", () => socket.destroy());
      socket.once("close", () => this.clients.delete(socket));
      void this.handle(socket).catch(() => socket.destroy());
    });
    this.server = server;
    server.maxConnections = 64;
    server.listen(Number(raw), "127.0.0.1");
    await once(server, "listening");
  }
  async onModuleDestroy() {
    for (const client of this.clients) client.destroy();
    const server = this.server;
    if (server?.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  private async handle(socket: Socket) {
    let pending: Buffer = Buffer.alloc(0);
    for await (const bytes of socket) {
      pending = Buffer.concat([pending, bytes]);
      while (pending.length) {
        const frame = readFrame(pending);
        if (!frame) break;
        pending = pending.subarray(frame.offset);
        const [name, ...args] = frame.args;
        const command = name!.toUpperCase();
        if (command === "QUIT") {
          socket.end(ok);
          return;
        }
        const reply = await this.execute(command, args).catch(
          () => `-ERR operation failed${  end}`,
        );
        await new Promise<void>((resolve, reject) =>
          socket.write(reply, (err) => (err ? reject(err) : resolve())),
        );
      }
    }
  }
  private async execute(cmd: string, args: string[]) {
    const [key, value, mode, duration] = args;
    switch (cmd) {
      case "HELLO":
        return "-NOPROTO unsupported protocol version\r\n";
      case "PING":
        if (args.length <= 1)
          return key === undefined ? `+PONG${  end}` : bulk(key);
        break;
      case "INFO":
        return bulk(`loading:0${  end}`);
      case "CLIENT":
        if (key?.toUpperCase() === "SETINFO") return ok;
        break;
      case "SELECT":
        if (args.length === 1 && key === "0") return ok;
        break;
      case "GET":
        if (args.length === 1) return bulk(await this.kv.getValue(key!));
        break;
      case "SET": {
        if (args.length !== 2 && args.length !== 4) break;
        let ttl: number | undefined;
        if (mode !== undefined) {
          if (!/^(?:ex|px)$/i.test(mode) || !/^\d+$/.test(duration!)) break;
          ttl = Number(duration) * (mode.toUpperCase() === "EX" ? 1000 : 1);
        }
        await this.kv.setValue(key!, value!, ttl);
        return ok;
      }
      case "MGET": {
        const { items } = await this.kv.batch(args);
        return [
          "*",
          items.length,
          end,
          ...items.map((item) => bulk(item.value)),
        ].join("");
      }
      case "MSET": {
        if (!args.length || args.length % 2) break;
        await this.kv.transaction(
          Array.from({ length: args.length / 2 }, (_, i) => ({
            key: args[i * 2]!,
            type: "SET",
            value: args[i * 2 + 1]!,
          })),
        );
        return ok;
      }
      case "DEL": {
        if (!args.length) break;
        const keys = [...new Set(args)];
        const { revision } = await this.kv.transaction(
          keys.map((key) => ({ key, type: "DELETE" })),
        );
        const removed = keys.filter(
          (key) => this.kv.at(key, revision - 1).value !== null,
        ).length;
        return [":", removed, end].join("");
      }
    }
    return error;
  }
}
