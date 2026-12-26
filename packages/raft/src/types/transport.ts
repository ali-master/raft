import type { MessageType } from "../constants";
import type {
  VoteResponse,
  VoteRequest,
  TimeoutNowRequest,
  PreVoteResponse,
  PreVoteRequest,
  InstallSnapshotResponse,
  InstallSnapshotRequest,
  AppendEntriesResponse,
  AppendEntriesRequest,
} from "./messages";

export type RaftRequest = {
  protocolVersions?: readonly number[];
  rpcId?: string;
  traceparent?: string;
  clusterId: string;
  from: string;
  to: string;
} & (
  | { type: MessageType.VOTE_REQUEST; payload: VoteRequest }
  | { type: MessageType.PRE_VOTE_REQUEST; payload: PreVoteRequest }
  | { type: MessageType.APPEND_ENTRIES; payload: AppendEntriesRequest }
  | { type: MessageType.INSTALL_SNAPSHOT; payload: InstallSnapshotRequest }
  | { type: MessageType.TIMEOUT_NOW_REQUEST; payload: TimeoutNowRequest }
);
export type RaftReply = { protocolVersion?: number; rpcId?: string } & (
  | VoteResponse
  | PreVoteResponse
  | AppendEntriesResponse
  | InstallSnapshotResponse
);
export type RaftReceiver = (request: RaftRequest) => Promise<RaftReply>;

export interface RaftTransport {
  start: (receive: RaftReceiver) => Promise<void>;
  request: (message: RaftRequest, signal: AbortSignal) => Promise<RaftReply>;
  stop: () => Promise<void>;
}
