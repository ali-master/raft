import { gzipSync, gunzipSync } from "node:zlib";
import { unpack, pack } from "msgpackr";
import { RaftCommandType } from "../types";
import { calculateChecksum } from "../utils/checksum";
import { MessageType } from "../constants";
import type { RaftRequest, RaftReply } from "../types";

export interface WireCodec {
  encode: (value: unknown, limit?: number) => Buffer;
  decode: (bytes: Buffer, limit: number) => unknown;
}
export const jsonCodec: WireCodec = {
  encode: (value) => Buffer.from(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(bytes.toString("utf8")),
};
export const messagePack: WireCodec = {
  encode: (value) => Buffer.from(pack(value)),
  decode: (bytes) => unpack(bytes),
};
export function gzipCodec(inner: WireCodec = jsonCodec): WireCodec {
  return {
    encode(value, limit = 16 * 1024 * 1024) {
      const bytes = inner.encode(value, limit);
      if (bytes.length > limit) throw new Error("Raft frame too large");
      return gzipSync(bytes);
    },
    decode(bytes, limit) {
      const raw = gunzipSync(bytes, { maxOutputLength: limit });
      if (raw.length > limit) throw new Error("Raft frame too large");
      return inner.decode(raw, limit);
    },
  };
}
export function encodeRpc(
  value: RaftRequest | RaftReply,
  limit: number,
  codec: WireCodec,
) {
  const body = codec.encode(
    "type" in value && value.type === MessageType.INSTALL_SNAPSHOT
      ? {
          ...value,
          payload: {
            ...value.payload,
            data: value.payload.data.toString("base64"),
          },
        }
      : value,
    limit,
  );
  if (!body.length || body.length > limit)
    throw new Error("Raft frame too large");
  return body;
}
export function parseRequest(raw: unknown): RaftRequest {
  const request = raw as RaftRequest;
  const payload = request?.payload;
  const index = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !payload ||
    !index(payload.term) ||
    typeof request.from !== "string" ||
    !request.from ||
    (request.type === MessageType.VOTE_REQUEST ||
    request.type === MessageType.PRE_VOTE_REQUEST
      ? request.payload.candidateId
      : request.payload.leaderId) !== request.from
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

export function parseReply(raw: unknown, message: RaftRequest) {
  const reply = raw as RaftReply;
  if (
    !Number.isSafeInteger(reply?.term) ||
    reply.term < 0 ||
    ([MessageType.VOTE_REQUEST, MessageType.PRE_VOTE_REQUEST].includes(
      message.type,
    ) &&
      (!("voteGranted" in reply) || typeof reply.voteGranted !== "boolean")) ||
    (message.type === MessageType.APPEND_ENTRIES &&
      (!("success" in reply) ||
        typeof reply.success !== "boolean" ||
        !Number.isSafeInteger(reply.lastLogIndex) ||
        reply.lastLogIndex < 0))
  )
    throw new Error("Invalid RPC reply");
  return reply;
}
