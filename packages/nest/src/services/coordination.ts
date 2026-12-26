import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { CoordinationStateMachine } from "@usex/raft";
import { Injectable, Inject, ConflictException } from "@nestjs/common";
import type { RaftNode } from "@usex/raft";
import { RAFT_NODE, RAFT_MODULE_OPTIONS } from "../constants";
import type { RaftModuleOptions } from "../interfaces";

export { CoordinationStateMachine };

@Injectable()
export class RaftCoordination {
  constructor(
    @Inject(RAFT_NODE) private readonly node: RaftNode,
    @Inject(RAFT_MODULE_OPTIONS)
    private readonly options: Pick<RaftModuleOptions, "stateMachine">,
  ) {}
  private get machine() {
    const machine = this.options.stateMachine;
    if (!(machine instanceof CoordinationStateMachine))
      throw new Error(
        "Configure CoordinationStateMachine on every voter and learner",
      );
    return machine;
  }
  private readonly scope = new AsyncLocalStorage<
    Map<string, { token: number; expiresAt: number }>
  >();
  currentFence(name: string) {
    const permit = this.scope.getStore()?.get(name);
    if (!permit || Date.now() >= permit.expiresAt)
      throw new Error("No live lock in this scope");
    return permit.token;
  }
  async withLock<T>(
    name: string,
    ttl: number,
    work: () => T | Promise<T>,
  ): Promise<T> {
    if (!name) throw new TypeError("Lock name required");
    const key = `lock:${name}`;
    const permit = await this.acquire(key, 1, ttl);
    if (!permit) throw new ConflictException("Lock unavailable");
    const context = new Map(this.scope.getStore());
    context.set(name, permit);
    let value: T;
    try {
      value = await this.scope.run(context, work);
    } catch (error) {
      context.delete(name);
      await this.release(key, permit.token).catch(() => false);
      throw error;
    }
    context.delete(name);
    await this.release(key, permit.token);
    return value;
  }
  async acquire(name: string, limit: number, ttl: number) {
    const now = Date.now();
    if (!Number.isSafeInteger(ttl) || ttl <= 0)
      throw new RangeError("Invalid permit TTL");
    const expiresAt = now + ttl;
    const token = await this.machine.submit(this.node, {
      op: "acquire",
      name,
      limit,
      now,
      expiresAt,
    });
    return token !== null && Date.now() < expiresAt
      ? { token, expiresAt }
      : null;
  }
  async release(name: string, token: number) {
    return (
      (await this.machine.submit(this.node, { op: "release", name, token })) !==
      null
    );
  }
  cacheStore() {
    return new RaftCacheStore(this.node, this.machine);
  }
  async consume(name: string, limit: number, windowMs: number, units = 1) {
    const remaining = await this.machine.submit(this.node, {
      op: "consume",
      name,
      limit,
      now: Date.now(),
      duration: windowMs,
      units,
    });
    return { allowed: remaining !== null, remaining: remaining ?? 0 };
  }
  async runScheduled(
    name: string,
    slot: number,
    work: () => unknown,
  ): Promise<boolean> {
    return this.machine.runScheduled(this.node, name, slot, work);
  }
  async nextId() {
    const id = await this.machine.submit(this.node, {
      op: "nextId",
      name: "global",
    });
    if (id === null) throw new RangeError("Sequence exhausted");
    return id;
  }
  async increment(name: string, delta = 1): Promise<number> {
    const value = await this.machine.submit(this.node, {
      op: "increment",
      name,
      delta,
    });
    if (value === null) throw new RangeError("Counter overflow");
    return value;
  }
  async counter(name: string) {
    await this.node.readIndex();
    return this.machine.counter(name);
  }
}

export class RaftCacheStore extends EventEmitter {
  readonly opts = {};
  namespace?: string;
  constructor(
    private readonly node: RaftNode,
    private readonly machine: CoordinationStateMachine,
  ) {
    super();
  }
  private get name() {
    return this.namespace || "keyv";
  }
  async get<Value = string>(key: string): Promise<Value | undefined> {
    const name = this.name;
    await this.node.readIndex();
    return this.machine.cached(name, key, Date.now()) as Value | undefined;
  }
  async set(key: string, value: string, ttl = 0) {
    if (typeof value !== "string" || !Number.isSafeInteger(ttl) || ttl < 0)
      throw new TypeError("Expected serialized Keyv value and nonnegative TTL");
    await this.machine.submit(this.node, {
      op: "set",
      name: this.name,
      key,
      value,
      expires: ttl ? Date.now() + ttl : 0,
    });
    return true;
  }
  async delete(key: string) {
    return (
      (await this.machine.submit(this.node, {
        op: "delete",
        name: this.name,
        key,
        now: Date.now(),
      })) !== null
    );
  }
  async clear() {
    await this.machine.submit(this.node, { op: "clear", name: this.name });
  }
}
