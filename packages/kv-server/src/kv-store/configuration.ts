import {
  Sse,
  Query,
  Post,
  ParseIntPipe,
  Param,
  NotFoundException,
  Get,
  Controller,
  Body,
  BadRequestException,
} from "@nestjs/common";
import { ApiTags, ApiResponse, ApiQuery, ApiProperty } from "@nestjs/swagger";
import { map } from "rxjs";
import { ConfigService } from "@nestjs/config";
import { Ajv } from "ajv";
import type { ValidateFunction } from "ajv";
import { IsObject } from "class-validator";
import { spacePrefix, KVSpaces } from "./spaces";

function environmentKey(name = "default") {
  if (typeof name !== "string" || !/^[-\w]{1,80}$/.test(name))
    throw new BadRequestException("Invalid environment");
  return name;
}
const Environment = () =>
  ApiQuery({ name: "environment", type: String, required: false });
class SettingsBody {
  @IsObject()
  @ApiProperty({ type: "object", additionalProperties: true })
  settings!: Record<string, unknown>;
}
@ApiTags("Service configuration")
@Controller("configuration/:service")
export class ConfigurationController {
  private readonly validators = new Map<string, ValidateFunction>();
  constructor(
    private readonly spaces: KVSpaces,
    config: ConfigService,
  ) {
    const raw = config.get<string>("KV_CONFIG_SCHEMAS");
    if (raw === undefined) return;
    const definitions = JSON.parse(raw);
    if (!Array.isArray(definitions))
      throw new Error("Expected configuration schemas");
    for (const item of definitions) {
      if (
        typeof item?.service !== "string" ||
        !item.schema ||
        typeof item.schema !== "object"
      )
        throw new Error("Invalid configuration schema");
      const key =
        spacePrefix("config", item.service) + environmentKey(item.environment);
      const validate = new Ajv({ strict: true, ownProperties: true }).compile(
        item.schema,
      );
      if (item.schema.$async || this.validators.has(key))
        throw new Error("Async or duplicate configuration schema");
      this.validators.set(key, validate);
    }
  }
  @Post()
  @Environment()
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
  async publish(
    @Param("service") service: string,
    @Body() body: SettingsBody,
    @Query("environment") environment?: string,
  ) {
    const flags = body.settings.flags;
    if (
      flags !== undefined &&
      (!flags ||
        typeof flags !== "object" ||
        Array.isArray(flags) ||
        Object.entries(flags).some(
          ([name, value]) =>
            !/^[-\w]{1,80}$/.test(name) || typeof value !== "boolean",
        ))
    )
      throw new BadRequestException("Expected named boolean flags");
    const validate = this.validators.get(
      spacePrefix("config", service) + environmentKey(environment),
    );
    if (validate && !validate(body.settings))
      throw new BadRequestException("Configuration does not match schema");
    const data = JSON.stringify(body.settings);
    if (Buffer.byteLength(data) > 65536)
      throw new BadRequestException("Settings exceed 64 KiB");
    return this.spaces.change(
      spacePrefix("config", service),
      environmentKey(environment),
      data,
    );
  }
  @Post("rollback/:revision")
  @Environment()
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
  rollback(
    @Param("service") service: string,
    @Param("revision", ParseIntPipe) revision: number,
    @Query("environment") environment?: string,
  ) {
    const { settings } = this.version(service, revision, environment);
    return this.publish(service, { settings }, environment);
  }
  @Get("flags/:flag")
  @Environment()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["revision", "enabled"],
      properties: {
        revision: { type: "integer", nullable: true },
        enabled: { type: "boolean" },
      },
    },
  })
  async flag(
    @Param("service") service: string,
    @Param("flag") flag: string,
    @Query("environment") environment?: string,
  ) {
    const { revision, settings } = await this.read(service, environment);
    return { revision, enabled: settings?.flags?.[flag] === true };
  }
  @Sse("watch")
  @Environment()
  @ApiResponse({
    status: 200,
    content: { "text/event-stream": { schema: { type: "string" } } },
  })
  watch(
    @Param("service") service: string,
    @Query("environment") environment?: string,
  ) {
    const key = spacePrefix("config", service) + environmentKey(environment);
    return this.spaces.watchVersion(key).pipe(
      map((item) => ({
        type: "configuration",
        id: String(item?.revision ?? 0),
        data: item
          ? { settings: JSON.parse(item.value), revision: item.revision }
          : { settings: null, revision: null },
      })),
    );
  }
  @Get("versions")
  @Environment()
  @ApiResponse({ status: 200, type: [Number] })
  versions(
    @Param("service") service: string,
    @Query("environment") environment?: string,
  ) {
    return this.spaces.versions(
      spacePrefix("config", service) + environmentKey(environment),
    );
  }
  @Get("versions/:revision")
  @Environment()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["revision", "settings"],
      properties: {
        revision: { type: "integer" },
        settings: { type: "object", additionalProperties: true },
      },
    },
  })
  version(
    @Param("service") service: string,
    @Param("revision", ParseIntPipe) revision: number,
    @Query("environment") environment?: string,
  ) {
    const item = this.spaces.version(
      spacePrefix("config", service) + environmentKey(environment),
      revision,
    );
    if (!item) throw new NotFoundException("Configuration version not found");
    return { revision: item.revision, settings: JSON.parse(item.value) };
  }
  @Get()
  @Environment()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["settings", "revision"],
      properties: {
        revision: { type: "integer", nullable: true },
        settings: {
          type: "object",
          additionalProperties: true,
          nullable: true,
        },
      },
    },
  })
  async read(
    @Param("service") service: string,
    @Query("environment") environment?: string,
  ) {
    const item = this.spaces.version(
      spacePrefix("config", service) + environmentKey(environment),
    );
    return item
      ? { revision: item.revision, settings: JSON.parse(item.value) }
      : { revision: null, settings: null };
  }
}
