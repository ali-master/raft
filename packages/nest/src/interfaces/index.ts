import type { Type, ModuleMetadata } from "@nestjs/common";
import type { StateMachine, RaftConfiguration } from "@usex/raft";
import type { RaftEventType } from "../constants";

export interface RaftModuleOptions extends Partial<RaftConfiguration> {
  nodeId: string;
  clusterId: string;
  stateMachine?: StateMachine;
  isGlobal?: boolean;
}

export interface RaftModuleAsyncOptions extends Pick<
  ModuleMetadata,
  "imports"
> {
  isGlobal?: boolean;
  useClass?: Type<RaftOptionsFactory>;
  useExisting?: Type<RaftOptionsFactory>;
  useFactory?: (
    ...args: any[]
  ) => Promise<RaftModuleOptions> | RaftModuleOptions;
  inject?: any[];
}

export interface RaftOptionsFactory {
  createRaftOptions: () => Promise<RaftModuleOptions> | RaftModuleOptions;
}

export interface RaftEventHandler {
  (event: any): void | Promise<void>;
}

export interface RaftEventHandlerMetadata {
  eventType: RaftEventType;
  target: any;
  propertyKey: string | symbol;
}

export interface RaftNodeMetadata {
  nodeId?: string;
  target: any;
}
