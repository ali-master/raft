import {
  Query,
  Post,
  Param,
  Get,
  Controller,
  Body,
  BadRequestException,
} from "@nestjs/common";
import { ApiTags, ApiResponse, ApiQuery, ApiProperty } from "@nestjs/swagger";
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
  constructor(private readonly spaces: KVSpaces) {}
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
    const data = JSON.stringify(body.settings);
    if (Buffer.byteLength(data) > 65536)
      throw new BadRequestException("Settings exceed 64 KiB");
    return this.spaces.change(
      spacePrefix("config", service),
      environmentKey(environment),
      data,
    );
  }
  @Get()
  @Environment()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["settings"],
      properties: {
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
    const { value } = await this.spaces.get(
      spacePrefix("config", service),
      environmentKey(environment),
    );
    return { settings: value === null ? null : JSON.parse(value) };
  }
}
