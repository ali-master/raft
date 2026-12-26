import { randomBytes, createHash } from "node:crypto";
import { vi, it, expect } from "vitest";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { allowed, AccessGuard } from "../../src/access";
import { KVStoreController } from "../../src/kv-store/kv-store.controller";
import { KVStoreService } from "../../src/kv-store/kv-store.service";
import { ConfigurationController } from "../../src/kv-store/configuration";
import { RaftRpcController } from "../../src/raft/raft-rpc.controller";

const token = () => randomBytes(32).toString("base64url");
const reader = token();
  const writer = token();
const grant = (secret: string, role: string) => ({
  subject: "client",
  role,
  sha256: createHash("sha256").update(secret).digest("hex"),
});
function config(values: Record<string, string>) {
  return { get: (key: string) => values[key] } as ConfigService;
}
async function start(values: Record<string, string>) {
  const module = await Test.createTestingModule({
    controllers: [KVStoreController],
    providers: [
      {
        provide: KVStoreService,
        useValue: { getValue: vi.fn(() => "data"), deleteValue: vi.fn() },
      },
      { provide: ConfigService, useValue: config(values) },
      { provide: APP_GUARD, useClass: AccessGuard },
    ],
  }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  await app.init();
  return app;
}
it("authorizes reads and writes at the HTTP boundary", async () => {
  const app = await start({
    KV_HTTP_GRANTS: JSON.stringify([
      grant(reader, "reader"),
      grant(writer, "writer"),
    ]),
  });
  try {
    for (const [key, method, status] of [
      ["", "GET", 401],
      [token(), "GET", 401],
      [reader, "GET", 200],
      [reader, "DELETE", 403],
      [writer, "DELETE", 200],
    ] as const)
      expect(
        (
          await app.inject({
            method,
            url: "/kv/x",
            headers: { authorization: `Bearer ${  key}` },
          })
        ).statusCode,
      ).toBe(status);
  } finally {
    await app.close();
  }
});
it("denies unknown controllers and separates operators and peers", () => {
  expect(allowed("writer", ConfigurationController, "POST")).toBe(false);
  expect(allowed("admin", ConfigurationController, "POST")).toBe(true);
  expect(allowed("admin", RaftRpcController, "POST")).toBe(false);
  expect(allowed("peer", RaftRpcController, "POST")).toBe(true);
  expect(allowed("peer", KVStoreController, "GET")).toBe(false);
  expect(allowed("admin", class Unknown {}, "GET")).toBe(false);
  const item = grant(reader, "reader");
  for (const bad of [
    "",
    "{}",
    JSON.stringify([item, item]),
    JSON.stringify([grant(reader, "root")]),
  ])
    expect(() => new AccessGuard(config({ KV_HTTP_GRANTS: bad }))).toThrow();
});
