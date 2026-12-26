import { Logger } from "@nestjs/common";
import type { Provider } from "@nestjs/common";
import { DiscoveryService } from "@nestjs/core";
import type { RaftNode, RaftEventType, RaftEvent } from "@usex/raft";
import type { EventEmitter } from "eventemitter3";
import { RAFT_NODE, RAFT_EVENT_METADATA, RAFT_EVENT_BUS } from "../constants";
import type { RaftEventHandlerMetadata } from "../interfaces";

export const raftEventBusProvider: Provider = {
  provide: RAFT_EVENT_BUS,
  useFactory: (node: RaftNode) => {
    // Since RaftNode extends EventEmitter, we can use it as the event bus
    return node as unknown as EventEmitter;
  },
  inject: [RAFT_NODE],
};

export const raftEventHandlerProvider: Provider = {
  provide: Symbol("RAFT_EVENT_HANDLER_INIT"),
  useFactory: (discovery: DiscoveryService, eventBus: EventEmitter) => {
    const listeners = new Map<
      RaftEventType,
      Set<(event: RaftEvent) => unknown>
    >();
    const logger = new Logger("RaftEvents");
    const dispatch = (event: RaftEvent) => {
      const handlers = listeners.get(event.type);
      if (!handlers) return;
      for (const handle of handlers) {
        try {
          Promise.resolve(handle(event)).catch((error) => logger.error(error));
        } catch (error) {
          logger.error(error);
        }
      }
    };
    return {
      onModuleInit() {
        const wrappers = [
          ...discovery.getProviders(),
          ...discovery.getControllers(),
        ];
        const instances = new Set(wrappers.map(({ instance }) => instance));
        for (const instance of instances) {
          if (!instance?.constructor) continue;
          const handlers: RaftEventHandlerMetadata[] =
            Reflect.getMetadata(
              RAFT_EVENT_METADATA.EVENT_TYPE,
              instance.constructor,
            ) ?? [];
          for (const { eventType, propertyKey } of handlers) {
            const method = instance[propertyKey];
            if (typeof method !== "function") continue;
            const group = listeners.get(eventType) ?? new Set();
            group.add(method.bind(instance));
            listeners.set(eventType, group);
          }
        }
        if (listeners.size) eventBus.on("raftEvent", dispatch);
      },
      onModuleDestroy() {
        if (listeners.size) eventBus.off("raftEvent", dispatch);
        listeners.clear();
      },
    };
  },
  inject: [DiscoveryService, RAFT_EVENT_BUS],
};
