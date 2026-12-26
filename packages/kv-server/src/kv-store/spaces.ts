import {
  Post,
  Param,
  Injectable,
  Get,
  Delete,
  Controller,
  ConflictException,
  Body,
  BadRequestException,
} from "@nestjs/common";
import { ApiTags, ApiResponse, ApiProperty } from "@nestjs/swagger";
import { IsString } from "class-validator";
import { Observable } from "rxjs";
import { ConfigService } from "@nestjs/config";
import type { KVQuota } from "./kv-state-machine";
import { KVStateMachine } from "./kv-state-machine";
import { EncryptionService } from "../encryption/encryption.service";
import { RaftService } from "../raft/raft.service";

const reserved = "\u0000raft:";
export function isPublicKey(key: string) {
  return !key.startsWith(reserved);
}
export function publicKey(key: string) {
  if (typeof key !== "string" || !key || !isPublicKey(key))
    throw new BadRequestException("Invalid or reserved key");
}
export function spacePrefix(kind: string, name: string) {
  if (!/^[\w-]{1,80}$/.test(name))
    throw new BadRequestException("Invalid namespace");
  return [reserved, kind, ":", name, ":"].join("");
}
export class SpaceValue {
  @ApiProperty({ type: String }) @IsString() value!: string;
}
@Injectable()
export class KVSpaces {
  private readonly quotas = new Map<string, KVQuota>();
  constructor(
    private readonly machine: KVStateMachine,
    private readonly encryption: EncryptionService,
    private readonly raft: RaftService,
    config: ConfigService,
  ) {
    const raw = config.get<string>("KV_TENANT_QUOTAS");
    if (raw === undefined) return;
    const quotas = JSON.parse(raw);
    if (!Array.isArray(quotas)) throw new Error("Expected tenant quotas");
    for (const quota of quotas) {
      if (
        typeof quota?.tenant !== "string" ||
        ![quota.maxBytes, quota.maxKeys].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw new Error("Invalid tenant quota");
      const prefix = spacePrefix("tenant", quota.tenant);
      if (this.quotas.has(prefix)) throw new Error("Duplicate tenant quota");
      this.quotas.set(prefix, {
        prefix,
        maxKeys: quota.maxKeys,
        maxBytes: quota.maxBytes,
      });
    }
  }
  watchVersion(key: string) {
    return new Observable<ReturnType<KVSpaces["version"]>>((subscriber) => {
      const subscription = this.machine.events.subscribe({
        next: (event) => {
          if (
            event.changes === null ||
            event.changes.some((change) => change.key === key)
          )
            subscriber.next(this.version(key));
        },
        complete: () => subscriber.complete(),
      });
      subscriber.next(this.version(key));
      return () => subscription.unsubscribe();
    });
  }
  versions(key: string) {
    return this.machine.getVersions(key).map((item) => item.revision);
  }
  version(key: string, revision?: number) {
    const applied = this.machine.getRevision();
    if (
      revision !== undefined &&
      (!Number.isSafeInteger(revision) || revision < 0 || revision > applied)
    )
      return null;
    const result = this.machine.at(key, revision ?? applied);
    if (
      result.value === null ||
      (revision !== undefined && revision !== result.modified)
    )
      return null;
    return {
      revision: result.modified!,
      value: this.encryption.decrypt(result.value),
    };
  }
  async get(prefix: string, key: string) {
    const value = await this.machine.getValue(prefix + key);
    return { value: value === null ? null : this.encryption.decrypt(value) };
  }
  async list(prefix: string) {
    return (await this.machine.listKeys())
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
  }
  async change(prefix: string, key: string, value: string | null) {
    if (!key || (value !== null && typeof value !== "string"))
      throw new BadRequestException("Invalid namespace write");
    const name = prefix + key;
    const op =
      value === null
        ? { type: "DELETE" as const, key: name }
        : {
            type: "SET" as const,
            key: name,
            value: this.encryption.encrypt(value),
          };
    const result = await this.machine.transact(
      [op],
      (command) => this.raft.apply(command),
      undefined,
      undefined,
      this.quotas.get(prefix),
    );
    if (!result.applied) throw new ConflictException("Tenant quota exceeded");
    return result;
  }
}
@ApiTags("Namespaces")
@Controller("namespaces/:namespace/keys")
export class NamespaceController {
  protected prefix(name: string) {
    return spacePrefix("namespace", name);
  }
  constructor(private readonly spaces: KVSpaces) {}
  @Get()
  @ApiResponse({ status: 200, type: [String] })
  list(@Param("namespace") name: string) {
    return this.spaces.list(this.prefix(name));
  }
  @Get(":key")
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["value"],
      properties: { value: { type: "string", nullable: true } },
    },
  })
  get(@Param("namespace") name: string, @Param("key") key: string) {
    return this.spaces.get(this.prefix(name), key);
  }
  @Post(":key")
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["revision", "applied"],
      properties: {
        revision: { type: "integer" },
        applied: { type: "boolean" },
      },
    },
  })
  set(
    @Param("namespace") name: string,
    @Param("key") key: string,
    @Body() body: SpaceValue,
  ) {
    return this.spaces.change(this.prefix(name), key, body.value);
  }
  @Delete(":key")
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["revision", "applied"],
      properties: {
        revision: { type: "integer" },
        applied: { type: "boolean" },
      },
    },
  })
  remove(@Param("namespace") name: string, @Param("key") key: string) {
    return this.spaces.change(this.prefix(name), key, null);
  }
}
