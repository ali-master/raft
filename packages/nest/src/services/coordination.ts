import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { Injectable, Inject, ConflictException } from "@nestjs/common";
import type { StateMachine, RaftNode } from "@usex/raft";
import { RAFT_NODE, RAFT_MODULE_OPTIONS } from "../constants";
import type { RaftModuleOptions } from "../interfaces";

interface Pool {
  limit: number;
  holders: { token: number; expiresAt: number }[];
}
function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
interface RateWindow {
  start: number;
  duration: number;
  limit: number;
  used: number;
}
interface CacheValue {
  value: string;
  expires: number;
}
type Operation =
  | { op: "set"; name: string; key: string; value: string; expires: number }
  | { op: "delete"; name: string; key: string; now: number }
  | { op: "clear"; name: string }
  | {
      op: "consume";
      name: string;
      now: number;
      duration: number;
      limit: number;
      units: number;
    }
  | { op: "claim"; name: string; slot: number }
  | {
      op: "acquire";
      name: string;
      limit: number;
      now: number;
      expiresAt: number;
    }
  | { op: "release"; name: string; token: number }
  | { op: "increment"; name: string; delta: number }
  | { op: "nextId"; name: "global" };
type Result = number | null;
interface Command {
  __raftCoordination: 1;
  id: string;
  operation: Operation;
}
function internal(command: unknown): command is Command {
  return (
    !!command &&
    typeof command === "object" &&
    Object.getOwnPropertyDescriptor(command, "__raftCoordination") !== undefined
  );
}

export class CoordinationStateMachine implements StateMachine {
  private stores = new Map<string, Map<string, CacheValue>>();
  private windows = new Map<string, RateWindow>();
  private slots = new Map<string, number>();
  private pools = new Map<string, Pool>();
  private sequence = 0;
  private counters = new Map<string, number>();
  private readonly pending = new Map<string, (result: Result) => void>();
  constructor(private readonly application?: StateMachine) {}
  validateCommand(command: unknown) {
    if (!internal(command)) {
      if (!this.application)
        throw new TypeError("Expected coordination command");
      this.application.validateCommand?.(command);
      return;
    }
    const op = command.operation;
    if (
      command.__raftCoordination !== 1 ||
      typeof command.id !== "string" ||
      !command.id ||
      typeof op?.name !== "string" ||
      !op.name
    )
      throw new TypeError("Invalid coordination command");
    switch (op.op) {
      case "set":
        if (
          typeof op.key === "string" &&
          typeof op.value === "string" &&
          (op.expires === 0 || positive(op.expires))
        )
          return;
        break;
      case "delete":
        if (typeof op.key === "string" && positive(op.now)) return;
        break;
      case "clear":
        return;
      case "consume":
        if (
          positive(op.limit) &&
          positive(op.units) &&
          positive(op.duration) &&
          positive(op.now) &&
          positive(op.now + op.duration)
        )
          return;
        break;
      case "claim":
        if (positive(op.slot)) return;
        break;
      case "acquire":
        if (
          positive(op.limit) &&
          Number.isSafeInteger(op.now) &&
          op.now >= 0 &&
          positive(op.expiresAt) &&
          op.expiresAt > op.now
        )
          return;
        break;
      case "release":
        if (positive(op.token)) return;
        break;
      case "nextId":
        if (op.name === "global") return;
        break;
      case "increment":
        if (Number.isSafeInteger(op.delta)) return;
        break;
    }
    throw new TypeError("Invalid coordination operation");
  }
  async submit(node: RaftNode, operation: Operation) {
    const id = randomUUID();
    let result: Result | undefined;
    this.pending.set(id, (value) => {
      result = value;
    });
    try {
      await node.appendLog({ __raftCoordination: 1, id, operation });
      if (result === undefined)
        throw new Error("Missing local coordination result");
      return result as Result;
    } finally {
      this.pending.delete(id);
    }
  }
  private execute(operation: Operation): Result {
    const { name } = operation;
    switch (operation.op) {
      case "set": {
        const entries = this.stores.get(name) ?? new Map<string, CacheValue>();
        entries.set(operation.key, {
          value: operation.value,
          expires: operation.expires,
        });
        this.stores.set(name, entries);
        return 1;
      }
      case "delete": {
        const entries = this.stores.get(name);
        const entry = entries?.get(operation.key);
        entries?.delete(operation.key);
        return entry && (!entry.expires || entry.expires > operation.now)
          ? 1
          : null;
      }
      case "clear":
        this.stores.delete(name);
        return 1;
      case "consume": {
        const { limit, duration, units, now } = operation;
        const prior = this.windows.get(name);
        const window =
          prior && now < prior.start + prior.duration
            ? prior
            : { start: now, duration, limit, used: 0 };
        if (
          now < window.start ||
          limit !== window.limit ||
          duration !== window.duration ||
          units > limit - window.used
        )
          return null;
        window.used += units;
        this.windows.set(name, window);
        return limit - window.used;
      }
      case "claim": {
        const { slot } = operation;
        if ((this.slots.get(name) ?? 0) >= slot) return null;
        this.slots.set(name, slot);
        return slot;
      }
      case "acquire": {
        const { limit, now, expiresAt } = operation;
        const pool = this.pools.get(name);
        const holders = pool?.holders.filter((h) => h.expiresAt > now) ?? [];
        if (
          (holders.length && pool?.limit !== limit) ||
          holders.length >= limit ||
          this.sequence === Number.MAX_SAFE_INTEGER
        )
          return null;
        const token = ++this.sequence;
        holders.push({ token, expiresAt });
        this.pools.set(name, { limit, holders });
        return token;
      }
      case "release": {
        const pool = this.pools.get(name);
        if (!pool) return null;
        const index = pool.holders.findIndex(
          (h) => h.token === operation.token,
        );
        if (index < 0) return null;
        pool.holders.splice(index, 1);
        if (!pool.holders.length) this.pools.delete(name);
        return operation.token;
      }
      case "nextId":
        return this.sequence === Number.MAX_SAFE_INTEGER
          ? null
          : ++this.sequence;
      case "increment": {
        const next = (this.counters.get(name) ?? 0) + operation.delta;
        if (!Number.isSafeInteger(next)) return null;
        this.counters.set(name, next);
        return next;
      }
    }
  }
  async apply(command: unknown) {
    if (!internal(command)) {
      if (!this.application)
        throw new TypeError("Expected coordination command");
      return this.application.apply(command);
    }
    this.validateCommand(command);
    const result = this.execute(command.operation);
    this.pending.get(command.id)?.(result);
  }
  cached(name: string, key: string, now: number) {
    const item = this.stores.get(name)?.get(key);
    return item && (!item.expires || item.expires > now)
      ? item.value
      : undefined;
  }
  counter(name: string) {
    return this.counters.get(name) ?? 0;
  }
  async getSnapshotData() {
    const application = this.application
      ? (await this.application.getSnapshotData()).toString("base64")
      : null;
    return Buffer.from(
      JSON.stringify({
        version: 1,
        sequence: this.sequence,
        stores: [...this.stores].map(([name, map]) => [name, [...map]]),
        windows: [...this.windows],
        slots: [...this.slots],
        pools: [...this.pools],
        counters: [...this.counters],
        application,
      }),
    );
  }
  async applySnapshot(bytes: Buffer) {
    const snapshot = JSON.parse(bytes.toString("utf8"));
    if (
      snapshot?.version !== 1 ||
      !Array.isArray(snapshot.counters) ||
      (this.application
        ? typeof snapshot.application !== "string"
        : snapshot.application !== null)
    )
      throw new Error("Incompatible coordination snapshot");
    const sequence = snapshot.sequence === undefined ? 0 : snapshot.sequence;
    if (!Number.isSafeInteger(sequence) || sequence < 0)
      throw new Error("Invalid sequence snapshot");
    const stores = new Map<string, Map<string, CacheValue>>();
    for (const [name, entries] of snapshot.stores ?? []) {
      if (typeof name !== "string" || !name || !Array.isArray(entries))
        throw new Error("Invalid cache snapshot");
      const map = new Map<string, CacheValue>(entries);
      for (const [key, item] of map)
        if (
          typeof key !== "string" ||
          typeof item.value !== "string" ||
          !(item.expires === 0 || positive(item.expires))
        )
          throw new Error("Invalid cache value");
      stores.set(name, map);
    }
    const windows = new Map<string, RateWindow>(snapshot.windows ?? []);
    for (const [name, w] of windows)
      if (
        !name ||
        typeof name !== "string" ||
        !positive(w.start) ||
        !positive(w.duration) ||
        !positive(w.limit) ||
        !positive(w.used) ||
        w.used > w.limit ||
        !positive(w.start + w.duration)
      )
        throw new Error("Invalid rate snapshot");
    const slots = new Map<string, number>(snapshot.slots ?? []);
    for (const [name, value] of slots)
      if (!name || typeof name !== "string" || !positive(value))
        throw new Error("Invalid schedule snapshot");
    const pools = new Map<string, Pool>(snapshot.pools ?? []);
    for (const [name, pool] of pools) {
      if (
        typeof name !== "string" ||
        !name ||
        !positive(pool.limit) ||
        !Array.isArray(pool.holders) ||
        pool.holders.length > pool.limit ||
        pool.holders.some(
          (h) =>
            !positive(h.token) || h.token > sequence || !positive(h.expiresAt),
        )
      )
        throw new Error("Invalid semaphore snapshot");
    }
    const counters = new Map<string, number>(snapshot.counters);
    for (const [name, value] of counters)
      if (!name || typeof name !== "string" || !Number.isSafeInteger(value))
        throw new Error("Invalid counter snapshot");
    if (this.application)
      await this.application.applySnapshot(
        Buffer.from(snapshot.application, "base64"),
      );
    this.stores = stores;
    this.windows = windows;
    this.slots = slots;
    this.pools = pools;
    this.sequence = sequence;
    this.counters = counters;
  }
}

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
    if (!positive(ttl)) throw new RangeError("Invalid permit TTL");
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
    const term = this.node.getCurrentTerm();
    if (
      (await this.machine.submit(this.node, { op: "claim", name, slot })) ===
      null
    )
      return false;
    await this.node.readIndex();
    if (this.node.getCurrentTerm() !== term) return false;
    await work();
    return true;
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
