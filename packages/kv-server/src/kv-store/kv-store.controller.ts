import {
  Sse,
  Query,
  Post,
  ParseIntPipe,
  Param,
  Get,
  Delete,
  Controller,
  Body,
} from "@nestjs/common";
import {
  ApiTags,
  ApiResponse,
  ApiQuery,
  ApiOperation,
  ApiBody,
} from "@nestjs/swagger";
import { KVStoreService } from "./kv-store.service";

import { Type } from "class-transformer";
import {
  ValidateNested,
  ValidateIf,
  Min,
  IsString,
  IsInt,
  IsIn,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  Allow,
} from "class-validator";

const changeSchema = {
  type: "array",
  minItems: 1,
  maxItems: 256,
  items: {
    type: "object",
    required: ["key", "type"],
    properties: {
      type: { type: "string", enum: ["SET", "DELETE"] },
      key: { type: "string" },
      value: { type: "string" },
    },
  },
};
class Change {
  @IsIn(["SET", "DELETE"]) type!: "SET" | "DELETE";
  @IsString() key!: string;
  @ValidateIf((obj: Change) => obj.type === "SET" || obj.value !== undefined)
  @IsString()
  value?: string;
}
class BatchBody {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(256)
  @IsString({ each: true })
  keys!: string[];
  @ValidateIf((obj: BatchBody) => obj.changes !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(256)
  @ValidateNested({ each: true })
  @Type(() => Change)
  changes?: Change[];
}
class TransactionBody {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(256)
  @ValidateNested({ each: true })
  @Type(() => Change)
  changes!: Change[];
}
class LeaseBody extends TransactionBody {
  @IsInt() @Min(1) ttlMs!: number;
}
class RenewBody {
  @IsInt() @Min(1) ttlMs!: number;
}
class SetValueBody {
  @ValidateIf((obj: SetValueBody) => obj.ttlMs !== undefined)
  @IsInt()
  @Min(1)
  ttlMs?: number;
  @IsString()
  value!: string;
}

class CompareBody {
  @IsString() value!: string;
  @Allow() expected!: string | number | null;
}
@ApiTags("KV Store")
@Controller("kv")
export class KVStoreController {
  constructor(private readonly kvStoreService: KVStoreService) {}

  @Post("leases/grant")
  @ApiBody({
    schema: {
      type: "object",
      required: ["ttlMs", "changes"],
      properties: {
        ttlMs: { type: "integer", minimum: 1 },
        changes: changeSchema,
      },
    },
  })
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
  grant(@Body() body: LeaseBody) {
    return this.kvStoreService.grant(body.changes, body.ttlMs);
  }
  @Post("leases/:id/renew")
  @ApiBody({
    schema: {
      type: "object",
      required: ["ttlMs"],
      properties: { ttlMs: { type: "integer", minimum: 1 } },
    },
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["applied", "revision"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
      },
    },
  })
  renew(@Param("id") id: string, @Body() body: RenewBody) {
    return this.kvStoreService.updateLease(id, body.ttlMs);
  }
  @Delete("leases/:id")
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["applied", "revision"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
      },
    },
  })
  revoke(@Param("id") id: string) {
    return this.kvStoreService.updateLease(id);
  }
  @Post(":key/cas")
  @ApiOperation({
    summary: "Set only when the current value, absence or revision matches",
  })
  @ApiBody({
    schema: {
      type: "object",
      required: ["value", "expected"],
      properties: {
        value: { type: "string" },
        expected: {
          oneOf: [
            { type: "integer", minimum: 0 },
            { type: "string", nullable: true },
          ],
        },
      },
    },
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["applied", "revision"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
      },
    },
  })
  compareAndSwap(@Param("key") key: string, @Body() body: CompareBody) {
    return this.kvStoreService.compareAndSwap(key, body.expected, body.value);
  }
  @Post("actions/batch")
  @ApiOperation({
    summary: "Read a batch at one revision after optional atomic changes",
  })
  @ApiBody({
    schema: {
      type: "object",
      required: ["keys"],
      properties: {
        keys: {
          type: "array",
          minItems: 1,
          maxItems: 256,
          items: { type: "string" },
        },
        changes: changeSchema,
      },
    },
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["revision", "items"],
      properties: {
        revision: { type: "integer" },
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["key", "modified", "value"],
            properties: {
              key: { type: "string" },
              modified: { type: "integer", nullable: true },
              value: { type: "string", nullable: true },
            },
          },
        },
      },
    },
  })
  batch(@Body() body: BatchBody) {
    return this.kvStoreService.batch(body.keys, body.changes);
  }
  @Post("actions/transaction")
  @ApiOperation({ summary: "Apply distinct changes at a single KV revision" })
  @ApiBody({
    schema: {
      type: "object",
      required: ["changes"],
      properties: {
        changes: changeSchema,
      },
    },
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["applied", "revision"],
      properties: {
        applied: { type: "boolean" },
        revision: { type: "integer" },
      },
    },
  })
  transaction(@Body() body: TransactionBody) {
    return this.kvStoreService.transaction(body.changes);
  }
  @Post(":key")
  @ApiOperation({ summary: "Set a value for a key" })
  @ApiBody({
    schema: {
      type: "object",
      required: ["value"],
      properties: {
        value: { type: "string" },
        ttlMs: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
  })
  @ApiResponse({ status: 400, description: "Invalid write body" })
  @ApiResponse({ status: 201, description: "Value set successfully" })
  async setValue(
    @Param("key") key: string,
    @Body() body: SetValueBody,
  ): Promise<void> {
    await this.kvStoreService.setValue(key, body.value, body.ttlMs);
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
  @Sse("events/watch")
  @ApiOperation({
    summary: "Stream local applied changes as server-sent events",
  })
  @ApiQuery({ name: "key", required: false, type: String })
  @ApiQuery({ name: "prefix", required: false, type: String })
  @ApiResponse({
    status: 200,
    content: { "text/event-stream": { schema: { type: "string" } } },
  })
  watch(@Query("key") key?: string, @Query("prefix") prefix?: string) {
    return this.kvStoreService.watch(key, prefix);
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
  @ApiQuery({
    name: "prefix",
    required: false,
    type: String,
    description: "Literal case-sensitive key prefix",
  })
  @ApiOperation({ summary: "List all keys" })
  @ApiResponse({
    status: 200,
    description: "Keys retrieved successfully",
    type: [String],
  })
  async listKeys(@Query("prefix") prefix?: string): Promise<string[]> {
    return this.kvStoreService.listKeys(prefix);
  }
}
