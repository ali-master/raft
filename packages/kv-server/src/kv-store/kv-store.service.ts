import {
  Logger,
  Injectable,
  ConflictException,
  BadRequestException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { spacePrefix, publicKey, isPublicKey } from "./spaces";
import { Observable } from "rxjs";
import type { MessageEvent } from "@nestjs/common";
import { QueryBus, EventBus, CommandBus } from "@nestjs/cqrs";
import { RaftService } from "../raft/raft.service";
import { validChanges, KVStateMachine } from "./kv-state-machine";
import type { KVOperation } from "./kv-state-machine";
import { EncryptionService } from "../encryption/encryption.service";
import { SetValueCommand } from "./commands/set-value.command";
import { GetValueQuery } from "./queries/get-value.query";
import { DeleteValueCommand } from "./commands/delete-value.command";
import { ListKeysQuery } from "./queries/list-keys.query";
import { ValueDeletedEvent } from "./events/value-deleted.event";
import { ValueSetEvent } from "./events/value-set.event";

@Injectable()
export class KVStoreService {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
    private readonly eventBus: EventBus,
    private readonly encryptionService: EncryptionService,
    private readonly stateMachine: KVStateMachine,
    private readonly raft: RaftService,
  ) {}

  async compareAndSwap(
    key: string,
    expected: string | number | null,
    value: string,
  ) {
    publicKey(key);
    if (
      !key ||
      typeof value !== "string" ||
      (expected !== null &&
        typeof expected !== "string" &&
        (!Number.isSafeInteger(expected) || expected < 0))
    )
      throw new BadRequestException("Expected a revision, string or null");
    return this.stateMachine.transact(
      [{ type: "SET", key, value: this.encryptionService.encrypt(value) }],
      (command) => this.raft.apply(command),
      typeof expected === "string"
        ? this.encryptionService.encrypt(expected)
        : expected,
    );
  }
  async batch(keys: string[], changes?: KVOperation[]) {
    if (
      !Array.isArray(keys) ||
      !keys.length ||
      keys.length > 256 ||
      keys.some((key) => !key || typeof key !== "string")
    )
      throw new BadRequestException("Expected 1 to 256 read keys");
    keys.forEach(publicKey);
    const revision =
      changes === undefined
        ? this.stateMachine.getRevision()
        : (await this.transaction(changes)).revision;
    return {
      revision,
      items: keys.map((key) => {
        const { modified, value } = this.at(key, revision);
        return { key, modified, value };
      }),
    };
  }
  async transaction(changes: KVOperation[]) {
    if (!validChanges(changes))
      throw new BadRequestException(
        "Expected 1 to 256 distinct SET or DELETE operations",
      );
    changes.forEach((item) => publicKey(item.key));
    const encrypted = changes.map(({ type, key, value }) =>
      type === "SET"
        ? { type, key, value: this.encryptionService.encrypt(value!) }
        : { type, key },
    );
    return this.stateMachine.transact(encrypted, (command) =>
      this.raft.apply(command),
    );
  }
  private deadline(ttlMs: number) {
    const expiresAt = Date.now() + ttlMs;
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1 ||
      !Number.isSafeInteger(expiresAt)
    )
      throw new BadRequestException("Invalid TTL");
    return expiresAt;
  }
  async grant(changes: KVOperation[], ttlMs: number) {
    if (
      !validChanges(changes) ||
      changes.some((change) => change.type !== "SET")
    )
      throw new BadRequestException("Expected distinct lease writes");
    changes.forEach((item) => publicKey(item.key));
    return this.grantInternal(changes, ttlMs);
  }
  async register(
    service: string,
    instance: string,
    url: string,
    ttlMs: number,
  ) {
    const key = spacePrefix("registry", service) + instance;
    return this.grantInternal([{ key, type: "SET", value: url }], ttlMs);
  }
  async discover(service: string) {
    const prefix = spacePrefix("registry", service);
    const keys = await this.stateMachine.listKeys();
    const revision = this.stateMachine.getRevision();
    return keys
      .filter((key) => key.startsWith(prefix))
      .sort()
      .flatMap((key) => {
        const { value } = this.stateMachine.at(key, revision);
        if (value === null) return [];
        return [
          {
            instance: key.slice(prefix.length),
            url: this.encryptionService.decrypt(value),
          },
        ];
      });
  }
  private async grantInternal(changes: KVOperation[], ttlMs: number) {
    const id = randomUUID();
    const expiresAt = this.deadline(ttlMs);
    const items = changes.map(({ key, value }) => ({
      key,
      type: "SET" as const,
      value: this.encryptionService.encrypt(value!),
      leaseId: id,
      expiresAt,
    }));
    const result = await this.stateMachine.transact(items, (command) =>
      this.raft.apply(command),
    );
    return { ...result, id, expiresAt };
  }
  async updateLease(id: string, ttlMs?: number) {
    const renewUntil = ttlMs === undefined ? undefined : this.deadline(ttlMs);
    return this.stateMachine.transact(
      [],
      (command) => this.raft.apply(command),
      undefined,
      { id, renewUntil },
    );
  }
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  onModuleInit() {
    this.timer = setInterval(() => {
      if (!this.sweeping && this.raft.isLeader())
        void this.expireDue().catch((error) =>
          Logger.error(error, "KV expiry"),
        );
    }, 500);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async expireDue() {
    if (this.sweeping || !this.raft.isLeader()) return;
    this.sweeping = true;
    try {
      for (const { key, revision, lease } of this.stateMachine.due(
        Date.now(),
      )) {
        if (!this.raft.isLeader()) break;
        await this.stateMachine.transact(
          lease ? [] : [{ type: "DELETE", key }],
          (command) => this.raft.apply(command),
          lease ? undefined : revision,
          lease,
        );
      }
    } finally {
      this.sweeping = false;
    }
  }
  async setValue(key: string, value: string, ttlMs?: number): Promise<void> {
    publicKey(key);
    if (ttlMs !== undefined) {
      const expiresAt = this.deadline(ttlMs);
      await this.stateMachine.transact(
        [
          {
            type: "SET",
            key,
            value: this.encryptionService.encrypt(value),
            expiresAt,
          },
        ],
        (command) => this.raft.apply(command),
      );
      await this.eventBus.publish(new ValueSetEvent(key));
      return;
    }
    const encryptedValue = this.encryptionService.encrypt(value);
    await this.commandBus.execute(new SetValueCommand(key, encryptedValue));
    await this.eventBus.publish(new ValueSetEvent(key));
  }

  async getValue(key: string): Promise<string | null> {
    publicKey(key);
    const encryptedValue = await this.queryBus.execute(new GetValueQuery(key));
    if (!encryptedValue) return null;
    return this.encryptionService.decrypt(encryptedValue);
  }

  async deleteValue(key: string): Promise<void> {
    publicKey(key);
    await this.commandBus.execute(new DeleteValueCommand(key));
    await this.eventBus.publish(new ValueDeletedEvent(key));
  }

  at(key: string, revision: number) {
    publicKey(key);
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new BadRequestException("Invalid revision");
    if (revision > this.stateMachine.getRevision())
      throw new ConflictException("Revision not yet applied");
    const record = this.stateMachine.at(key, revision);
    return {
      ...record,
      value:
        record.value === null
          ? null
          : this.encryptionService.decrypt(record.value),
    };
  }
  watch(key?: string, prefix?: string) {
    if (
      (key === undefined) === (prefix === undefined) ||
      typeof (key ?? prefix) !== "string" ||
      key === ""
    )
      throw new BadRequestException("Choose a key or prefix");
    if (key !== undefined) publicKey(key);
    return new Observable<MessageEvent>((subscriber) => {
      const subscription = this.stateMachine.events.subscribe({
        next: ({ revision, changes }) => {
          if (changes === null) {
            subscriber.next({
              type: "reset",
              id: String(revision),
              data: { revision },
            });
            return;
          }
          const selected = changes
            .filter((item) => isPublicKey(item.key))
            .filter((item) =>
              key !== undefined
                ? item.key === key
                : item.key.startsWith(prefix!),
            );
          if (selected.length)
            subscriber.next({
              type: "change",
              id: String(revision),
              data: { revision, changes: selected },
            });
        },
        complete: () => subscriber.complete(),
      });
      const revision = this.stateMachine.getRevision();
      subscriber.next({
        type: "ready",
        id: String(revision),
        data: { revision },
      });
      return () => subscription.unsubscribe();
    });
  }
  history(key: string) {
    publicKey(key);
    return {
      revision: this.stateMachine.getRevision(),
      versions: this.stateMachine.getVersions(key),
    };
  }
  async listKeys(prefix?: string): Promise<string[]> {
    if (prefix !== undefined && typeof prefix !== "string")
      throw new BadRequestException("Invalid key prefix");
    const all: string[] = await this.queryBus.execute(new ListKeysQuery());
    const keys = all.filter(isPublicKey);
    return prefix === undefined
      ? keys
      : keys.filter((key) => key.startsWith(prefix)).sort();
  }

  async isHealthy(): Promise<boolean> {
    const { ErrorHandler } = await import("../shared/index.js");
    return ErrorHandler.safeExecuteWithBoolean(async () => {
      await this.stateMachine.ping();
    });
  }
}
