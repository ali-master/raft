import {
  Post,
  ParseIntPipe,
  Param,
  Get,
  Delete,
  Controller,
  Body,
} from "@nestjs/common";
import { ApiTags, ApiResponse, ApiOperation, ApiBody } from "@nestjs/swagger";
import { KVStoreService } from "./kv-store.service";

import { IsString } from "class-validator";

class SetValueBody {
  @IsString()
  value!: string;
}

@ApiTags("KV Store")
@Controller("kv")
export class KVStoreController {
  constructor(private readonly kvStoreService: KVStoreService) {}

  @Post(":key")
  @ApiOperation({ summary: "Set a value for a key" })
  @ApiBody({
    schema: {
      type: "object",
      required: ["value"],
      properties: { value: { type: "string" } },
      additionalProperties: false,
    },
  })
  @ApiResponse({ status: 400, description: "Invalid write body" })
  @ApiResponse({ status: 201, description: "Value set successfully" })
  async setValue(
    @Param("key") key: string,
    @Body() body: SetValueBody,
  ): Promise<void> {
    await this.kvStoreService.setValue(key, body.value);
  }

  @Get(":key/at/:revision")
  @ApiOperation({ summary: "Read a value at an applied KV revision" })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["revision", "modified", "value"],
      properties: {
        revision: { type: "integer", minimum: 0 },
        modified: { type: "integer", nullable: true },
        value: { type: "string", nullable: true },
      },
    },
  })
  @ApiResponse({ status: 409, description: "Revision not yet applied" })
  @ApiResponse({ status: 400, description: "Invalid revision" })
  at(
    @Param("key") key: string,
    @Param("revision", ParseIntPipe) revision: number,
  ) {
    return this.kvStoreService.at(key, revision);
  }
  @Get(":key/history")
  @ApiOperation({ summary: "List applied key revisions and deletion markers" })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["revision", "versions"],
      properties: {
        revision: { type: "integer", minimum: 0 },
        versions: {
          type: "array",
          items: {
            type: "object",
            required: ["revision", "deleted"],
            properties: {
              revision: { type: "integer" },
              deleted: { type: "boolean" },
            },
          },
        },
      },
    },
  })
  history(@Param("key") key: string) {
    return this.kvStoreService.history(key);
  }
  @Get(":key")
  @ApiOperation({ summary: "Get a value by key" })
  @ApiResponse({
    status: 200,
    description: "Value or null for a missing key",
    content: {
      "text/plain": { schema: { type: "string" } },
      "application/json": {
        schema: { type: "string", nullable: true, enum: [null] },
      },
    },
  })
  async getValue(@Param("key") key: string): Promise<string | null> {
    return this.kvStoreService.getValue(key);
  }

  @Delete(":key")
  @ApiOperation({ summary: "Delete a value by key" })
  @ApiResponse({ status: 200, description: "Value deleted successfully" })
  async deleteValue(@Param("key") key: string): Promise<void> {
    await this.kvStoreService.deleteValue(key);
  }

  @Get()
  @ApiOperation({ summary: "List all keys" })
  @ApiResponse({
    status: 200,
    description: "Keys retrieved successfully",
    type: [String],
  })
  async listKeys(): Promise<string[]> {
    return this.kvStoreService.listKeys();
  }
}
