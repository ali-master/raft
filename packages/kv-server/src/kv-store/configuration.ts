import {
  Post,
  Param,
  Get,
  Controller,
  Body,
  BadRequestException,
} from "@nestjs/common";
import { ApiTags, ApiResponse, ApiProperty } from "@nestjs/swagger";
import { IsObject } from "class-validator";
import { spacePrefix, KVSpaces } from "./spaces";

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
  async publish(@Param("service") service: string, @Body() body: SettingsBody) {
    const data = JSON.stringify(body.settings);
    if (Buffer.byteLength(data) > 65536)
      throw new BadRequestException("Settings exceed 64 KiB");
    return this.spaces.change(spacePrefix("config", service), "default", data);
  }
  @Get()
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
  async read(@Param("service") service: string) {
    const { value } = await this.spaces.get(
      spacePrefix("config", service),
      "default",
    );
    return { settings: value === null ? null : JSON.parse(value) };
  }
}
