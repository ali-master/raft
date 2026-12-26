import { timingSafeEqual, createHash } from "node:crypto";
import {
  UnauthorizedException,
  Injectable,
  ForbiddenException,
} from "@nestjs/common";
import type { ExecutionContext, CanActivate } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { HealthController } from "./health/health.controller";
import { RaftRpcController } from "./raft/raft-rpc.controller";
import { ConfigurationController } from "./kv-store/configuration";
import { TenantController } from "./kv-store/tenant";
import { KVStoreController } from "./kv-store/kv-store.controller";
import { NamespaceController } from "./kv-store/spaces";
import { RegistryController } from "./kv-store/registry";
import { RaftController } from "./raft/raft.controller";

import { oidcVerifier } from "./oidc";
import { isRole, ApiKeys } from "./api-keys";
import type { Role } from "./api-keys";
interface Principal {
  subject: string;
  role: Role;
}
interface Grant extends Principal {
  digest: Buffer;
}
const dataRoutes = new Set<Function>([
  KVStoreController,
  NamespaceController,
  RegistryController,
]);
export function allowed(role: Role, controller: Function, method: string) {
  if (controller === RaftRpcController)
    return role === "peer" && method === "POST";
  if (role === "peer") return false;
  const read = method === "GET" || method === "HEAD";
  if (controller === RaftController) return read;
  if (controller === ConfigurationController) return role === "admin" || read;
  return (
    dataRoutes.has(controller) &&
    (read || role === "writer" || role === "admin")
  );
}
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly grants: Grant[] = [];
  private readonly keys?: ApiKeys;
  private readonly verify?: ReturnType<typeof oidcVerifier>;
  private readonly enabled: boolean;
  constructor(config: ConfigService) {
    const raw = config.get<string>("KV_HTTP_GRANTS");
    const dir = config.get<string>("KV_API_KEY_DIR");
    if (dir !== undefined) this.keys = new ApiKeys(dir);
    const oidc = config.get<string>("KV_OIDC");
    if (oidc !== undefined) this.verify = oidcVerifier(oidc);
    this.enabled = raw !== undefined || !!this.keys || !!this.verify;
    if (raw === undefined) return;
    let items;
    try {
      items = JSON.parse(raw);
    } catch {
      throw new Error("Invalid KV_HTTP_GRANTS");
    }
    if (!Array.isArray(items))
      throw new Error("Expected an array of HTTP grants");
    for (const entry of items) {
      if (
        typeof entry?.subject !== "string" ||
        !entry.subject.trim() ||
        !isRole(entry.role) ||
        typeof entry.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(entry.sha256)
      )
        throw new Error("Invalid HTTP grant");
      const digest = Buffer.from(entry.sha256, "hex");
      if (this.grants.some((g) => timingSafeEqual(digest, g.digest)))
        throw new Error("Duplicate HTTP grant");
      this.grants.push({ subject: entry.subject, role: entry.role, digest });
    }
  }
  async canActivate(context: ExecutionContext) {
    const controller = context.getClass();
    if (
      !this.enabled ||
      controller === HealthController ||
      controller === TenantController
    )
      return true;
    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      method: string;
      principal?: Principal;
    }>();
    const token = /^Bearer (\S{32,8192})$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (!token) throw new UnauthorizedException();
    const digest = createHash("sha256").update(token).digest();
    const grant =
      this.grants.find((g) => timingSafeEqual(g.digest, digest)) ??
      (await this.keys?.authenticate(token)) ??
      (await this.verify?.(token));
    if (!grant) throw new UnauthorizedException();
    if (!allowed(grant.role, controller, request.method))
      throw new ForbiddenException();
    request.principal = { subject: grant.subject, role: grant.role };
    return true;
  }
}
