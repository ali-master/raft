import { ServiceUnavailableException, Inject } from "@nestjs/common";
import { RaftState } from "@usex/raft";
import type { RaftNode } from "@usex/raft";
import { RaftCoordination } from "../services/coordination";
import { RAFT_NODE } from "../constants";

const injected = Symbol("raftNode");
const coordination = Symbol("coordination");

function intercept(
  run: (
    node: RaftNode,
    invoke: () => unknown,
    service: RaftCoordination,
  ) => unknown,
  needsCoordination = false,
): MethodDecorator {
  return (target, key, descriptor: PropertyDescriptor) => {
    if (typeof target === "function" || typeof descriptor.value !== "function")
      throw new TypeError("Expected an instance method");
    if (!Reflect.hasOwnMetadata(injected, target)) {
      Inject(RAFT_NODE)(target, injected);
      Reflect.defineMetadata(injected, true, target);
    }
    if (needsCoordination && !Reflect.hasOwnMetadata(coordination, target)) {
      Inject(RaftCoordination)(target, coordination);
      Reflect.defineMetadata(coordination, true, target);
    }
    const method = descriptor.value;
    const wrapper = function (
      this: { [injected]: RaftNode; [coordination]: RaftCoordination },
      ...args: unknown[]
    ) {
      const node = this[injected];
      if (!node) throw new ServiceUnavailableException("Missing Raft node");
      return run(node, () => method.apply(this, args), this[coordination]);
    };
    for (const name of Reflect.getOwnMetadataKeys(method))
      Reflect.defineMetadata(
        name,
        Reflect.getOwnMetadata(name, method),
        wrapper,
      );
    Object.defineProperty(wrapper, "name", { value: String(key) });
    descriptor.value = wrapper;
  };
}
export function LeaderOnly(): MethodDecorator {
  return intercept((node, invoke) => {
    if (!node.isRunning() || node.getState() !== RaftState.LEADER)
      throw new ServiceUnavailableException("Running Raft leader required");
    return invoke();
  });
}
export function RequireQuorum(): MethodDecorator {
  return intercept(async (node, invoke) => {
    const term = node.getCurrentTerm();
    try {
      await node.readIndex();
    } catch (error) {
      throw new ServiceUnavailableException("Raft quorum unavailable", {
        cause: error,
      });
    }
    if (
      !node.isRunning() ||
      node.getState() !== RaftState.LEADER ||
      node.getCurrentTerm() !== term
    )
      throw new ServiceUnavailableException("Leadership changed");
    return invoke();
  });
}
export function Replicated(): MethodDecorator {
  return replicate(false);
}
export function RaftTransaction(): MethodDecorator {
  return replicate(true);
}
function replicate(transaction: boolean): MethodDecorator {
  return intercept(async (node, invoke) => {
    if (!node.isRunning() || node.getState() !== RaftState.LEADER)
      throw new ServiceUnavailableException("Running Raft leader required");
    const term = node.getCurrentTerm();
    const command = await invoke();
    if (command === undefined)
      throw new TypeError("Missing replicated command");
    if (node.getCurrentTerm() !== term)
      throw new ServiceUnavailableException("Leadership changed");
    if (transaction && (!Array.isArray(command) || !command.length))
      throw new TypeError("Expected a nonempty command array");
    await node.appendLog(command);
    return command;
  });
}

export function DistributedLock(
  name: string,
  options: { ttl: number },
): MethodDecorator {
  return intercept(
    (_node, invoke, service) => service.withLock(name, options.ttl, invoke),
    true,
  );
}
