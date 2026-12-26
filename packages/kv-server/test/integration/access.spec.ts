import { rm, readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeys } from "../../src/api-keys";
import { randomBytes, createHash } from "node:crypto";
import { vi, it, expect } from "vitest";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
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
            headers: { authorization: `Bearer ${key}` },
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

it("issues, lists, expires and revokes keys without restarting the HTTP server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raft-http-"));
  const keys = new ApiKeys(dir);
  const app = await start({ KV_API_KEY_DIR: dir });
  try {
    const get = async (key: string) =>
      (
        await app.inject({
          method: "GET",
          url: "/kv/x",
          headers: { authorization: `Bearer ${key}` },
        })
      ).statusCode;
    const key = await keys.issue("operator", "reader", 30);
    expect(await get(key.token)).toBe(200);
    expect(await get(`${key.token.slice(0, -2)}!!`)).toBe(401);
    expect(await readFile(join(dir, `${key.id}.json`), "utf8")).not.toContain(
      key.token,
    );
    expect(await keys.list()).toEqual([
      {
        id: key.id,
        subject: "operator",
        role: "reader",
        expiresAt: key.expiresAt,
      },
    ]);
    vi.spyOn(Date, "now").mockReturnValue(key.expiresAt);
    try {
      expect(await keys.authenticate(key.token)).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
    await expect(keys.revoke("../secret")).rejects.toThrow();
    await keys.revoke(key.id);
    expect(await get(key.token)).toBe(401);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("checks signed access tokens, issuer, audience, role, expiry and subject", async () => {
  const issuer = "https://issuer.example/realms/ops";
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "current" }] };
  const app = await start({
    KV_OIDC: JSON.stringify({ issuer, audience: "raft", jwks }),
  });
  try {
    const status = async (
      overrides: Record<string, unknown>,
      key = privateKey,
    ) => {
      const jwt = await new SignJWT({
        iss: issuer,
        aud: "raft",
        sub: "user",
        raft_role: "reader",
        exp: Math.floor(Date.now() / 1000) + 60,
        ...overrides,
      })
        .setProtectedHeader({ kid: "current", alg: "ES256" })
        .sign(key);
      return (
        await app.inject({
          method: "GET",
          url: "/kv/x",
          headers: { authorization: `Bearer ${jwt}` },
        })
      ).statusCode;
    };
    expect(await status({})).toBe(200);
    for (const claims of [
      { iss: "wrong" },
      { aud: "wrong" },
      { sub: "" },
      { exp: 1 },
      { raft_role: "peer" },
      { raft_role: "unknown" },
    ])
      expect(await status(claims)).toBe(401);
    expect(await status({}, (await generateKeyPair("ES256")).privateKey)).toBe(
      401,
    );
    expect(
      () =>
        new AccessGuard(
          config({
            KV_OIDC: JSON.stringify({
              issuer,
              audience: "raft",
              jwksUri: "http://issuer.example",
            }),
          }),
        ),
    ).toThrow();
  } finally {
    await app.close();
  }
});

it("audits decisions and results without credential, URL or value leakage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-log-"));
  const file = join(dir, "audit.jsonl");
  const app = await start({
    KV_HTTP_GRANTS: JSON.stringify([grant(reader, "reader")]),
    KV_AUDIT_FILE: file,
  });
  try {
    for (const method of ["GET", "DELETE"] as const)
      await app.inject({
        method,
        url: "/kv/hidden",
        headers: { authorization: `Bearer ${  reader}` },
      });
    await vi.waitFor(async () => {
      const contents = await readFile(file, "utf8");
      expect(contents).not.toContain("hidden");
      expect(contents).not.toContain(reader);
      expect(contents).not.toContain("data");
      const rows = contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows.map((r) => r.event)).toContain("denied");
      expect(
        rows.filter((r) => r.event === "finished").map((r) => r.status),
      ).toEqual([200, 403]);
      expect(rows.every((r) => r.subject === "client")).toBe(true);
    });
    await rm(dir, { recursive: true });
    const response = await app.inject({
      method: "GET",
      url: "/kv/x",
      headers: { authorization: `Bearer ${  reader}` },
    });
    expect(response.statusCode).toBe(503);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
