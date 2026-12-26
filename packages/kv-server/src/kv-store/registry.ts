import { Post, Param, Get, Controller, Body } from "@nestjs/common";
import { ApiTags, ApiResponse, ApiProperty } from "@nestjs/swagger";
import { Min, Matches, IsUrl, IsInt } from "class-validator";
import { KVStoreService } from "./kv-store.service";
class Registration {
  @ApiProperty({ type: String }) @Matches(/^[\w-]{1,80}$/) instance!: string;
  @ApiProperty({ type: String })
  @IsUrl({
    protocols: ["http", "https"],
    require_protocol: true,
    require_tld: false,
    disallow_auth: true,
  })
  url!: string;
  @ApiProperty({ type: Number, minimum: 1 }) @IsInt() @Min(1) ttlMs!: number;
}
@ApiTags("Service registry")
@Controller("registry/:service")
export class RegistryController {
  constructor(private readonly kv: KVStoreService) {}
  @Post()
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["id", "expiresAt", "revision", "applied"],
      properties: {
        id: { type: "string" },
        expiresAt: { type: "integer" },
        revision: { type: "integer" },
        applied: { type: "boolean" },
      },
    },
  })
  register(@Param("service") service: string, @Body() body: Registration) {
    return this.kv.register(service, body.instance, body.url, body.ttlMs);
  }
  @Get()
  @ApiResponse({
    status: 200,
    schema: {
      type: "array",
      items: {
        type: "object",
        required: ["instance", "url"],
        properties: { instance: { type: "string" }, url: { type: "string" } },
      },
    },
  })
  discover(@Param("service") service: string) {
    return this.kv.discover(service);
  }
}
