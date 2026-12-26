import { timingSafeEqual, createHash } from "node:crypto";
import {
  UseGuards,
  UnauthorizedException,
  Injectable,
  ForbiddenException,
  Controller,
} from "@nestjs/common";
import type { ExecutionContext, CanActivate } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ApiTags, ApiResponse, ApiBearerAuth } from "@nestjs/swagger";
import { spacePrefix, NamespaceController } from "./spaces";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}
interface Grant {
  subject: string;
  tenant: string;
  role: "reader" | "writer";
  digest: Buffer;
}
@Injectable()
export class TenantGuard implements CanActivate {
  private readonly grants: Grant[] = [];
  constructor(config: ConfigService) {
    const raw = config.get<string>("KV_TENANT_ACCESS");
    if (raw === undefined) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid KV_TENANT_ACCESS");
    }
    if (!Array.isArray(parsed)) throw new Error("Expected tenant grants");
    for (const item of parsed) {
      if (
        !item ||
        typeof item.subject !== "string" ||
        !item.subject.trim() ||
        typeof item.tenant !== "string" ||
        typeof item.token !== "string" ||
        !/^\S{32,512}$/.test(item.token) ||
        !["reader", "writer"].includes(item.role)
      )
        throw new Error("Invalid tenant grant");
      spacePrefix("tenant", item.tenant);
      const hash = digest(item.token);
      if (this.grants.some((g) => timingSafeEqual(hash, g.digest)))
        throw new Error("Duplicate tenant token");
      this.grants.push({
        subject: item.subject,
        role: item.role,
        tenant: item.tenant,
        digest: hash,
      });
    }
  }
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      params: { namespace: string };
      principal?: Pick<Grant, "role" | "subject">;
      method: string;
    }>();
    const token = /^Bearer (\S{32,512})$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (!token) throw new UnauthorizedException();
    const hash = digest(token);
    const identity = this.grants.find((entry) =>
      timingSafeEqual(hash, entry.digest),
    );
    if (!identity) throw new UnauthorizedException();
    request.principal = { subject: identity.subject, role: identity.role };
    if (
      identity.tenant !== request.params.namespace ||
      (!["GET", "HEAD"].includes(request.method) && identity.role !== "writer")
    )
      throw new ForbiddenException();
    return true;
  }
}
@ApiTags("Tenants")
@ApiBearerAuth()
@ApiResponse({ status: 409, description: "Tenant quota exceeded" })
@ApiResponse({ status: 401, description: "Invalid credentials" })
@ApiResponse({ status: 403, description: "Access denied" })
@UseGuards(TenantGuard)
@Controller("tenants/:namespace/keys")
export class TenantController extends NamespaceController {
  protected override prefix(name: string) {
    return spacePrefix("tenant", name);
  }
}
