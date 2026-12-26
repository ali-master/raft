import { writeFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, join } from "node:path";
import { Test } from "@nestjs/testing";
import { ConfigModule } from "@nestjs/config";
import { CqrsModule } from "@nestjs/cqrs";
import { ValidationPipe } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import type { OpenAPIObject } from "@nestjs/swagger";
import IORedis from "ioredis";
import { RaftState, RaftNode } from "@usex/raft";
import { vi, it, expect, describe, beforeAll, afterAll } from "vitest";
import { RespServer, readFrame } from "../../src/kv-store/resp";
import { KVStoreModule } from "../../src/kv-store/kv-store.module";
import { KVStoreService } from "../../src/kv-store/kv-store.service";
import { KVStateMachine } from "../../src/kv-store/kv-state-machine";
import { EncryptionService } from "../../src/encryption/encryption.service";
import { getGlobalRedisContext } from "../shared/test-setup";

describe("KV data isolation and HTTP contract", () => {
  let app: NestFastifyApplication;
  let kv: KVStoreService;
  let dataDir: string;
  let baseUrl: string;
  let document: OpenAPIObject;
  let isolatedRedis: IORedis;
  let isolatedState: KVStateMachine;
  let sdkDir: string;
  const packageDir = resolve(__dirname, "../../../kv-server-sdk");

  beforeAll(async () => {
    const { container } = getGlobalRedisContext();
    dataDir = await mkdtemp(join(tmpdir(), "raft-kv-audit-"));
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [
            () => ({
              REDIS_HOST: container.getHost(),
              REDIS_PORT: container.getMappedPort(6379),
              RAFT_NODE_ID: "kv-audit",
              KV_RESP_PORT: 0,
              KV_CONFIG_SCHEMAS: JSON.stringify([
                {
                  service: "schema-test",
                  environment: "prod",
                  schema: {
                    type: "object",
                    properties: { workers: { type: "integer", minimum: 1 } },
                    required: ["workers"],
                    additionalProperties: false,
                  },
                },
              ]),
              KV_TENANT_QUOTAS: JSON.stringify([
                { tenant: "limited", maxKeys: 1, maxBytes: 5 },
              ]),
              KV_TENANT_ACCESS: JSON.stringify([
                {
                  tenant: "limited",
                  subject: "user4",
                  role: "writer",
                  token: "q".repeat(32),
                },
                {
                  tenant: "north",
                  subject: "user1",
                  role: "writer",
                  token: "w".repeat(32),
                },
                {
                  tenant: "north",
                  subject: "user2",
                  role: "reader",
                  token: "r".repeat(32),
                },
                {
                  tenant: "south",
                  subject: "user3",
                  role: "writer",
                  token: "s".repeat(32),
                },
              ]),
              RAFT_CLUSTER_ID: dataDir,
              RAFT_DATA_DIR: dataDir,
              ENCRYPTION_KEY: "audit-only-key-not-for-production",
            }),
          ],
        }),
        CqrsModule,
        KVStoreModule,
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    kv = app.get(KVStoreService);
    await vi.waitFor(
      () => expect(app.get(RaftNode).getState()).toBe(RaftState.LEADER),
      {
        timeout: 8000,
      },
    );
    document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle("KV audit").setVersion("1").build(),
    );
    await writeFile(
      join(dataDir, "openapi.json"),
      JSON.stringify(document, null, 2),
    );
    const config = {
      host: container.getHost(),
      port: container.getMappedPort(6379),
      db: 15,
      keyPrefix: "audit-kv:",
    };
    isolatedRedis = new IORedis(config);
    isolatedState = new KVStateMachine(app.get(EncryptionService), config);
    sdkDir = await mkdtemp(join(packageDir, "node_modules/.raft-audit-"));
    await promisify(execFile)(
      process.execPath,
      [
        "run",
        "generate:client",
        "-i",
        join(dataDir, "openapi.json"),
        "-o",
        join(sdkDir, "client"),
      ],
      { cwd: packageDir },
    );
  }, 30000);

  afterAll(async () => {
    await isolatedState?.cleanup();
    await isolatedRedis?.quit();
    await app?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (sdkDir) await rm(sdkDir, { recursive: true, force: true });
  });

  it("round trips Unicode values through the actual Fastify HTTP API", async () => {
    const response = await fetch(`${baseUrl}/kv/http-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "سلام 🌍" }),
    });
    expect(response.status).toBe(201);
    expect(await (await fetch(`${baseUrl}/kv/http-key`)).text()).toBe(
      "سلام 🌍",
    );
    expect(await (await fetch(`${baseUrl}/kv`)).json()).toContain("http-key");
    expect(
      (await fetch(`${baseUrl}/kv/http-key`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(await kv.getValue("http-key")).toBeNull();
  });

  it("does not overwrite user data during a health check", async () => {
    await kv.setValue("health-check", "user-owned-data");
    const index = app.get(RaftNode).getCommitIndex();
    expect(await kv.isHealthy()).toBe(true);
    expect(app.get(RaftNode).getCommitIndex()).toBe(index);
    expect(await kv.getValue("health-check")).toBe("user-owned-data");
  });

  it("generates and compiles the SDK from the running server contract", async () => {
    const run = promisify(execFile);
    const tsconfig = join(sdkDir, "tsconfig.json");
    await writeFile(
      tsconfig,
      JSON.stringify({
        extends: join(packageDir, "tsconfig.json"),
        compilerOptions: { rootDir: "./client", noEmit: true },
        include: ["client/**/*.ts"],
        exclude: [],
      }),
    );
    try {
      await run(process.execPath, ["run", "tsc", "-p", tsconfig], {
        cwd: packageDir,
      });
    } catch (error) {
      throw new Error(
        `Generated SDK compilation failed:\n${(error as { stdout?: string }).stdout}`,
      );
    }
  }, 30000);

  it("reads real HTTP data through the generated SDK", async () => {
    await kv.setValue("sdk-read", "SDK data");
    const script = join(sdkDir, "read.ts");
    await writeFile(
      script,
      `import assert from "node:assert/strict";
import { kvStoreControllerGetValue, kvStoreControllerListKeys } from "./client/sdk.gen";
const baseUrl = process.argv[2];
const response = await kvStoreControllerGetValue({ baseUrl, path: { key: "sdk-read" }, throwOnError: true });
assert.equal(response.data, "SDK data");
const missing = await kvStoreControllerGetValue({ baseUrl, path: { key: "sdk-absent" }, throwOnError: true });
assert.equal(missing.data, null);
const keys = await kvStoreControllerListKeys({ baseUrl, throwOnError: true });
assert.ok(keys.data.includes("sdk-read"));
`,
    );
    await promisify(execFile)(process.execPath, [script, baseUrl]);
  });

  it("writes real HTTP data through the generated SDK", async () => {
    const script = join(sdkDir, "write.ts");
    await writeFile(
      script,
      `import { kvStoreControllerSetValue } from "./client/sdk.gen";
await kvStoreControllerSetValue({ baseUrl: process.argv[2], path: { key: "sdk-write" }, body: { value: "SDK write" }, throwOnError: true });
`,
    );
    await promisify(execFile)(process.execPath, [script, baseUrl]);
    expect(await kv.getValue("sdk-write")).toBe("SDK write");
  });

  it.each([
    {},
    { value: 42 },
    { value: null },
    { value: { invalid: true } },
    { value: "ok", other: true },
  ])("rejects invalid HTTP bodies %j with a client error", async (body) => {
    const index = app.get(RaftNode).getCommitIndex();
    const response = await fetch(`${baseUrl}/kv/bad-body`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(app.get(RaftNode).getCommitIndex()).toBe(index);
    expect(await kv.getValue("bad-body")).toBeNull();
  });

  it("documents the actual body and return types for SDK generation", () => {
    const route = document.paths["/kv/{key}"]!;
    expect.soft(route.post?.requestBody).toMatchObject({
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["value"],
            properties: { value: { type: "string" } },
          },
        },
      },
    });
    expect.soft(route.get?.responses["200"]).toHaveProperty("content");
    expect(document.paths["/kv"]?.get?.responses["200"]).toHaveProperty(
      "content",
    );
  });

  it("isolates application prefixes on a shared DB", async () => {
    const { container } = getGlobalRedisContext();
    const make = (keyPrefix: string) =>
      new KVStateMachine(app.get(EncryptionService), {
        host: container.getHost(),
        port: container.getMappedPort(6379),
        db: 15,
        keyPrefix,
      });
    const first = make("one:");
    const second = make("two:");
    try {
      await first.apply(
        JSON.stringify({ type: "SET", key: "same", value: "private" }),
      );
      expect(await second.getValue("same")).toBeNull();
      await second.applySnapshot(await first.getSnapshotData());
      await first.apply(JSON.stringify({ type: "DELETE", key: "same" }));
      expect(await second.getValue("same")).toBe("private");
    } finally {
      await Promise.all([first.cleanup(), second.cleanup()]);
    }
  });

  it("lists only keys owned by the KV state machine", async () => {
    // This Redis database is owned exclusively by the test container.
    await isolatedRedis.set("unrelated-state", "must-survive");
    await isolatedState.apply(
      JSON.stringify({ type: "SET", key: "owned", value: "value" }),
    );
    expect(await isolatedState.listKeys()).toEqual(["owned"]);
  });

  it("excludes unrelated Redis data from snapshots", async () => {
    await isolatedRedis.set("unrelated-state", "must-survive");
    await isolatedState.apply(
      JSON.stringify({ type: "SET", key: "owned", value: "value" }),
    );
    const snapshot = JSON.parse(
      (await isolatedState.getSnapshotData()).toString(),
    );
    expect(Object.keys(snapshot.data)).toEqual(["owned"]);
  });

  it("restores only its own hash and rejects malformed or unscoped snapshots", async () => {
    await isolatedState.apply(
      JSON.stringify({ type: "SET", key: "__proto__", value: "private" }),
    );
    const saved = await isolatedState.getSnapshotData();
    await isolatedState.apply(
      JSON.stringify({ type: "DELETE", key: "__proto__" }),
    );
    await isolatedState.apply(
      JSON.stringify({ type: "SET", key: "later", value: "extra" }),
    );
    await isolatedState.applySnapshot(saved);
    expect(await isolatedState.getValue("__proto__")).toBe("private");
    expect(await isolatedState.getValue("later")).toBeNull();
    for (const payload of [
      { data: { foreign: "old" } },
      { version: 1, data: { bad: 5 } },
      { version: 1, data: [] },
    ]) {
      await expect(
        isolatedState.applySnapshot(
          Buffer.from(JSON.stringify({ ...payload, timestamp: 1 })),
        ),
      ).rejects.toThrow();
      expect(await isolatedState.getValue("__proto__")).toBe("private");
    }
  });

  it("preserves unrelated Redis data when installing a snapshot", async () => {
    await isolatedRedis.set("unrelated-state", "must-survive");
    await isolatedState.applySnapshot(
      Buffer.from(JSON.stringify({ data: {}, timestamp: Date.now() })),
    );
    expect(await isolatedState.listKeys()).toEqual([]);
    expect(await isolatedRedis.get("unrelated-state")).toBe("must-survive");
  });

  it("retains encrypted MVCC versions and tombstones across snapshots", async () => {
    const state = isolatedState;
    const start = state.getRevision();
    const key = "versions";
    await state.apply(
      JSON.stringify({ type: "SET", key, value: "first-secret" }),
    );
    await state.apply(JSON.stringify({ type: "DELETE", key }));
    await state.apply(
      JSON.stringify({ type: "SET", key, value: "second-secret" }),
    );
    const saved = await state.getSnapshotData();
    expect(saved.toString()).not.toContain("first-secret");
    const expected = [
      { revision: start + 1, deleted: false },
      { revision: start + 2, deleted: true },
      { revision: start + 3, deleted: false },
    ];
    expect(state.getVersions(key)).toEqual(expected);
    await state.apply(JSON.stringify({ type: "DELETE", key }));
    await state.applySnapshot(saved);
    expect(state.getVersions(key)).toEqual(expected);
    expect(await state.getValue(key)).toBe("second-secret");
    const external = new KVStateMachine(app.get(EncryptionService), {
      host: getGlobalRedisContext().container.getHost(),
      port: getGlobalRedisContext().container.getMappedPort(6379),
      db: 15,
      keyPrefix: "audit-kv:",
    });
    try {
      await expect(external.getSnapshotData()).rejects.toThrow(
        "Missing version chain",
      );
    } finally {
      await external.cleanup();
    }
    const malformed = JSON.parse(saved.toString());
    malformed.revision = 0;
    await expect(
      state.applySnapshot(Buffer.from(JSON.stringify(malformed))),
    ).rejects.toThrow("version");
    expect(await state.getValue(key)).toBe("second-secret");
    const legacy = {
      version: 1,
      timestamp: 1,
      data: JSON.parse(saved.toString()).data,
    };
    await state.applySnapshot(Buffer.from(JSON.stringify(legacy)));
    expect(state.getVersions(key)).toEqual([{ revision: 0, deleted: false }]);
  });

  it("reports ordered HTTP history without returning sensitive values", async () => {
    const url = `${baseUrl}/kv/history-test/history`;
    expect((await (await fetch(url)).json()).versions).toEqual([]);
    await kv.setValue("history-test", "private-value");
    await kv.deleteValue("history-test");
    await kv.setValue("other-key", "x");
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.versions).toEqual([
      { revision: data.revision - 2, deleted: false },
      { revision: data.revision - 1, deleted: true },
    ]);
    expect(JSON.stringify(data)).not.toContain("private-value");
    expect(document.paths["/kv/{key}/history"]?.get).toBeDefined();
  });

  it("distinguishes historical absence, empty values, deletions and future reads", async () => {
    const key = "historical";
    const read = (revision: number | string) =>
      fetch(`${baseUrl}/kv/${key}/at/${revision}`);
    const before = kv.history(key).revision;
    await kv.setValue(key, "");
    await kv.setValue("unrelated", "x");
    await kv.deleteValue(key);
    await kv.setValue(key, "دوباره");
    expect(await (await read(before)).json()).toEqual({
      revision: before,
      modified: null,
      value: null,
    });
    expect(await (await read(before + 2)).json()).toEqual({
      revision: before + 2,
      modified: before + 1,
      value: "",
    });
    expect(await (await read(before + 3)).json()).toEqual({
      revision: before + 3,
      modified: before + 3,
      value: null,
    });
    expect((await (await read(before + 4)).json()).value).toBe("دوباره");
    expect((await read(before + 5)).status).toBe(409);
    for (const bad of ["bad", -1, "1.2", "100000000000000000000"])
      expect((await read(bad)).status).toBe(400);
  });

  it("applies distinct transactional changes at one revision and rejects malformed batches", async () => {
    const submit = (changes: unknown) =>
      fetch(`${baseUrl}/kv/actions/transaction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes }),
      });
    await kv.setValue("tx-b", "before");
    const before = kv.history("tx-b").revision;
    const put = { type: "SET", key: "tx-a", value: "" };
    for (const group of [
      [],
      [put, put],
      [put, { type: "SET", key: "tx-b" }],
      [put, { type: "DELETE", key: "tx-b", value: "x" }],
      [put, null],
      [put, { type: "SET", key: "bad", value: "a", extra: true }],
    ]) {
      expect((await submit(group)).status).toBe(400);
    }
    expect(await kv.getValue("tx-a")).toBeNull();
    expect(await kv.getValue("tx-b")).toBe("before");
    const result = await submit([put, { type: "DELETE", key: "tx-b" }]);
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({
      applied: true,
      revision: before + 1,
    });
    expect(kv.at("tx-a", before + 1).value).toBe("");
    expect(kv.at("tx-b", before + 1).value).toBeNull();
    expect(kv.at("tx-b", before).value).toBe("before");
    expect(await kv.getValue("tx-a")).toBe("");
    expect(await kv.getValue("tx-b")).toBeNull();
  });

  it("serializes racing CAS by version, value or absence and leaves mismatches unchanged", async () => {
    const cas = (expected: unknown, value: string) =>
      fetch(`${baseUrl}/kv/cas-key/cas`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected, value }),
      });
    for (const bad of [undefined, {}, false, -1, 1.2])
      expect((await cas(bad, "x")).status).toBe(400);
    const initial = await (await cas(null, "")).json();
    expect(initial.applied).toBe(true);
    expect(await (await cas(null, "y")).json()).toEqual({
      applied: false,
      revision: initial.revision,
    });
    const matched = await (await cas("", "compare-private")).json();
    expect(matched.applied).toBe(true);
    const results = await Promise.all(
      ["a", "b"].map(async (v) => (await cas(matched.revision, v)).json()),
    );
    expect(results.filter((x) => x.applied)).toHaveLength(1);
    expect(kv.history("cas-key").revision).toBe(matched.revision + 1);
    expect(["a", "b"]).toContain(await kv.getValue("cas-key"));
    expect(await (await cas("mismatch", "z")).json()).toEqual({
      applied: false,
      revision: matched.revision + 1,
    });
  });

  it("filters keys by literal Unicode prefix and preserves the unfiltered endpoint", async () => {
    const names = ["پیش[*b", "پیش[*a", "پیشab", "xپیش[*"];
    await kv.transaction(
      names.map((key) => ({ type: "SET", key, value: "v" })),
    );
    const url = `${baseUrl}/kv?prefix=${encodeURIComponent("پیش[*")}`;
    expect(await (await fetch(url)).json()).toEqual([names[1], names[0]]);
    expect(await (await fetch(`${baseUrl}/kv`)).json()).toEqual(
      expect.arrayContaining(names),
    );
    await kv.deleteValue(names[0]!);
    expect(await (await fetch(url)).json()).toEqual([names[1]]);
    expect(await kv.listKeys("unlikely-missing")).toEqual([]);
  });

  it("returns ordered batch reads from the written revision including duplicates and misses", async () => {
    const batch = (body: unknown) =>
      fetch(`${baseUrl}/kv/actions/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const keys = ["batch-b", "batch-missing", "batch-a", "batch-b"];
    const changes = [
      { type: "SET", key: "batch-a", value: "" },
      { type: "SET", key: "batch-b", value: "B" },
    ];
    expect((await batch({ changes, keys: [] })).status).toBe(400);
    expect(await kv.getValue("batch-a")).toBeNull();
    const { revision, items } = await (await batch({ changes, keys })).json();
    expect(items.map((item: { key: string }) => item.key)).toEqual(keys);
    expect(items.map((item: { value: string | null }) => item.value)).toEqual([
      "B",
      null,
      "",
      "B",
    ]);
    expect(items[0].modified).toBe(revision);
    expect(items[1].modified).toBeNull();
    expect(await (await batch({ keys })).json()).toEqual({ revision, items });
  });

  it("streams filtered applied changes through Fastify SSE and releases the subscription", async () => {
    const signal = AbortSignal.timeout(4500);
    const response = await fetch(`${baseUrl}/kv/events/watch?prefix=watch-`, {
      signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (part: string) => {
      while (!text.includes(part)) {
        const { done, value } = await reader.read();
        if (done) throw new Error("SSE ended");
        text += decoder.decode(value, { stream: true });
      }
    };
    try {
      await until("event: ready");
      await kv.transaction([
        { key: "watch-a", type: "SET", value: "private" },
        { key: "ignored", type: "SET", value: "secret" },
        { key: "watch-b", type: "DELETE" },
      ]);
      await until("watch-b");
      expect(text).toContain("watch-a");
      expect(text).not.toContain("private");
      expect(text).not.toContain("ignored");
      expect(text.match(/event: change/g)).toHaveLength(1);
    } finally {
      await reader.cancel();
    }
    const seen: unknown[] = [];
    const sub = kv.watch("single").subscribe((e) => seen.push(e));
    await kv.setValue("single-x", "x");
    await kv.setValue("single", "y");
    sub.unsubscribe();
    await kv.deleteValue("single");
    expect(seen).toHaveLength(2);
    expect(() => kv.watch("single", "other")).toThrow();
    expect(() => kv.watch()).toThrow();
  });

  it("expires keys by replicated revision and protects concurrent overwrites", async () => {
    const put = (ttlMs: unknown) =>
      fetch(`${baseUrl}/kv/ttl-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "short", ttlMs }),
      });
    for (const ttl of [0, null, -1, 1.1, "2"])
      expect((await put(ttl)).status).toBe(400);
    expect((await put(200)).status).toBe(201);
    const revision = kv.history("ttl-key").revision;
    await vi.waitFor(
      async () => expect(await kv.getValue("ttl-key")).toBeNull(),
      { timeout: 4000 },
    );
    expect(kv.at("ttl-key", revision).value).toBe("short");
    expect(kv.history("ttl-key").versions.slice(-1)[0]?.deleted).toBe(true);
    await kv.setValue("ttl-key", "old", 30000);
    const old = kv.history("ttl-key").revision;
    await kv.setValue("ttl-key", "new");
    expect((await kv.compareAndSwap("ttl-key", old, "wrong")).applied).toBe(
      false,
    );
    expect(await kv.getValue("ttl-key")).toBe("new");
    const expiry = Date.now() + 30000;
    await isolatedState.apply(
      JSON.stringify({
        type: "SET",
        key: "deadline",
        value: "v",
        expiresAt: expiry,
      }),
    );
    const saved = await isolatedState.getSnapshotData();
    await isolatedState.apply(
      JSON.stringify({ type: "DELETE", key: "deadline" }),
    );
    expect(isolatedState.due(expiry)).toEqual([]);
    await isolatedState.applySnapshot(saved);
    expect(isolatedState.due(expiry)).toEqual([
      { key: "deadline", revision: isolatedState.getRevision() },
    ]);
  });

  it("renews and revokes grouped leases, skipping replaced keys and stale expiry commands", async () => {
    const post = (path: string, body: unknown) =>
      fetch(`${baseUrl}/kv/leases/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const changes = ["lease-a", "lease-b"].map((key) => ({
      key,
      type: "SET" as const,
      value: key,
    }));
    const grant = await (await post("grant", { changes, ttlMs: 30000 })).json();
    expect(grant.applied).toBe(true);
    const sm = app.get(KVStateMachine);
    const stale = sm
      .due(grant.expiresAt)
      .find((entry) => entry.lease?.id === grant.id)!.lease;
    const renewed = await (
      await post(`${grant.id}/renew`, { ttlMs: 60000 })
    ).json();
    expect(renewed.applied).toBe(true);
    expect(
      sm.due(grant.expiresAt).some((entry) => entry.lease?.id === grant.id),
    ).toBe(false);
    expect(
      (
        await sm.transact(
          [],
          (command) =>
            app
              .get(RaftNode)
              .appendLog(command)
              .then(() => {}),
          undefined,
          stale,
        )
      ).applied,
    ).toBe(false);
    await kv.setValue("lease-a", "replaced");
    const revoke = await fetch(`${baseUrl}/kv/leases/${grant.id}`, {
      method: "DELETE",
    });
    expect((await revoke.json()).applied).toBe(true);
    expect(await kv.getValue("lease-a")).toBe("replaced");
    expect(await kv.getValue("lease-b")).toBeNull();
    expect((await kv.updateLease(grant.id, 100)).applied).toBe(false);
    await kv.grant(changes, 20);
    await vi.waitFor(
      async () => expect(await kv.getValue("lease-a")).toBeNull(),
      { timeout: 4000 },
    );
    expect(await kv.getValue("lease-b")).toBeNull();
  });

  it("isolates named key spaces from each other and public operations", async () => {
    const route = (name: string) => `${baseUrl}/namespaces/${name}/keys`;
    const write = (name: string, value: string) =>
      fetch(`${route(name)}/same`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
      });
    const seen: unknown[] = [];
    const sub = kv.watch(undefined, "").subscribe((e) => seen.push(e));
    try {
      expect((await write("blue", "1")).status).toBe(201);
      expect((await write("green", "2")).status).toBe(201);
      expect((await write("bad:name", "x")).status).toBe(400);
      expect(await (await fetch(`${route("blue")}/same`)).json()).toEqual({
        value: "1",
      });
      expect(await (await fetch(route("green"))).json()).toEqual(["same"]);
      expect(
        (await kv.listKeys()).some((key) => key.includes("namespace:blue")),
      ).toBe(false);
      const key = `${String.fromCharCode(0)}raft:namespace:blue:same`;
      await expect(kv.getValue(key)).rejects.toThrow("reserved");
      await expect(kv.transaction([{ type: "DELETE", key }])).rejects.toThrow(
        "reserved",
      );
      await expect(kv.batch([key])).rejects.toThrow("reserved");
      expect(() => kv.history(key)).toThrow("reserved");
      expect(
        (await fetch(`${route("blue")}/same`, { method: "DELETE" })).status,
      ).toBe(200);
      expect(await (await fetch(route("blue"))).json()).toEqual([]);
      expect(await (await fetch(`${route("green")}/same`)).json()).toEqual({
        value: "2",
      });
      expect(seen).toHaveLength(1);
    } finally {
      sub.unsubscribe();
    }
  });

  it("binds tenant reads and writes to authenticated identities", async () => {
    const call = (tenant: string, token: string, method = "GET") =>
      fetch(`${baseUrl}/tenants/${tenant}/keys/config`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token.repeat(32)}`,
        },
        body: method === "POST" ? JSON.stringify({ value: tenant }) : undefined,
      });
    expect((await call("north", "")).status).toBe(401);
    expect((await call("north", "x")).status).toBe(401);
    expect((await call("south", "w")).status).toBe(403);
    expect((await call("north", "r", "POST")).status).toBe(403);
    expect((await call("north", "w", "POST")).status).toBe(201);
    expect((await call("south", "s", "POST")).status).toBe(201);
    expect(await (await call("north", "r")).json()).toEqual({ value: "north" });
    expect(await (await call("south", "s")).json()).toEqual({ value: "south" });
    expect(
      await (await fetch(`${baseUrl}/namespaces/north/keys/config`)).json(),
    ).toEqual({ value: null });
    expect(await kv.getValue("config")).toBeNull();
  });

  it("serializes per-tenant key and byte quotas including overwrites and deletion", async () => {
    const call = (key: string, value: string | null) =>
      fetch(`${baseUrl}/tenants/limited/keys/${key}`, {
        method: value === null ? "DELETE" : "POST",
        headers: {
          Authorization: `Bearer ${"q".repeat(32)}`,
          ...(value === null ? {} : { "Content-Type": "application/json" }),
        },
        body: value === null ? undefined : JSON.stringify({ value }),
      });
    const outcomes = await Promise.all([call("a", "۱۲"), call("b", "۱۲")]);
    expect(outcomes.map((r) => r.status).sort()).toEqual([201, 409]);
    const key = outcomes[0]!.status === 201 ? "a" : "b";
    expect((await call(key, "۱۲۳")).status).toBe(409);
    expect((await call(key, "1234")).status).toBe(201);
    expect((await call(key, null)).status).toBe(200);
    expect((await call("c", "")).status).toBe(201);
  });

  it("serves RESP2 pipelines over loopback and rejects invalid protocol input", async () => {
    const redis = new IORedis({
      host: "127.0.0.1",
      port: app.get(RespServer).port!,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    try {
      expect(await redis.ping()).toBe("PONG");
      expect(await redis.set("resp-key", "فارسی")).toBe("OK");
      expect(await kv.getValue("resp-key")).toBe("فارسی");
      expect(await redis.mset("resp-a", "", "resp-b", "B")).toBe("OK");
      const result = await redis
        .pipeline()
        .get("resp-key")
        .mget("resp-a", "resp-b", "resp-miss")
        .del("resp-a", "resp-b", "resp-miss")
        .exec();
      expect(result).toEqual([
        [null, "فارسی"],
        [null, ["", "B", null]],
        [null, 2],
      ]);
      await expect(redis.call("UNSUPPORTED")).rejects.toThrow("unsupported");
      expect(await redis.get("resp-a")).toBeNull();
      await redis.quit();
    } finally {
      redis.disconnect();
    }
    const frame = Buffer.from("*1\r\n$4\r\nPING\r\n");
    for (let i = 0; i < frame.length; i++)
      expect(readFrame(frame.subarray(0, i))).toBeUndefined();
    expect(readFrame(frame)?.args).toEqual(["PING"]);
    for (const raw of ["*999999\r\n", "*1\r\n$9999999\r\n", "*1\r\n$1\r\nx!!"])
      expect(() => readFrame(Buffer.from(raw))).toThrow();
  });

  it("discovers leased service instances and ignores obsolete registrations", async () => {
    const path = `${baseUrl}/registry/db`;
    const submit = (url: string, ttlMs = 10000) =>
      fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: "db-1", url, ttlMs }),
      });
    const list = async () => await (await fetch(path)).json();
    expect((await submit("file:///etc/hosts")).status).toBe(400);
    const one = await (await submit("https://db.internal")).json();
    expect(one.applied).toBe(true);
    const replacement = await (await submit("https://new.internal")).json();
    expect((await kv.updateLease(one.id)).applied).toBe(false);
    expect(await list()).toEqual([
      { instance: "db-1", url: "https://new.internal" },
    ]);
    expect((await kv.updateLease(replacement.id, 20)).applied).toBe(true);
    await vi.waitFor(async () => expect(await list()).toEqual([]), {
      timeout: 4000,
    });
  });

  it("stores dynamic configuration documents outside public key space", async () => {
    const route = `${baseUrl}/configuration/catalog`;
    const post = (settings: unknown) =>
      fetch(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings }),
      });
    expect((await (await fetch(route)).json()).settings).toBeNull();
    for (const bad of [false, null, [], { big: "a".repeat(65537) }])
      expect((await post(bad)).status).toBe(400);
    const doc = {
      label: "محصول",
      limits: { max: 4 },
      colors: ["red", "green"],
    };
    expect((await post(doc)).status).toBe(201);
    expect((await (await fetch(route)).json()).settings).toEqual(doc);
    expect(
      (await kv.listKeys()).some((key) => key.includes("config:catalog")),
    ).toBe(false);
  });

  it("isolates configuration environments and rejects invalid environment names", async () => {
    const route = `${baseUrl}/configuration/env-test?environment=`;
    const write = (env: string) =>
      fetch(route + env, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { env } }),
      });
    expect((await write("prod")).status).toBe(201);
    expect((await write("stage")).status).toBe(201);
    expect((await write("prod:stage")).status).toBe(400);
    for (const env of ["prod", "stage"])
      expect((await (await fetch(route + env)).json()).settings).toEqual({
        env,
      });
    expect((await (await fetch(`${route}default`)).json()).settings).toBeNull();
  });

  it("versions configuration documents by exact service and environment revision", async () => {
    const route = `${baseUrl}/configuration/versions-test`;
    const publish = async (n: number, env: string) =>
      (
        await (
          await fetch(`${route}?environment=${env}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ settings: { n } }),
          })
        ).json()
      ).revision;
    const first = await publish(1, "prod");
    const other = await publish(2, "dev");
    const last = await publish(3, "prod");
    expect(
      await (await fetch(`${route}/versions?environment=prod`)).json(),
    ).toEqual([first, last]);
    expect(
      await (await fetch(`${route}/versions/${first}?environment=prod`)).json(),
    ).toEqual({ revision: first, settings: { n: 1 } });
    expect(
      (await fetch(`${route}/versions/${other}?environment=prod`)).status,
    ).toBe(404);
    expect(await (await fetch(`${route}?environment=prod`)).json()).toEqual({
      revision: last,
      settings: { n: 3 },
    });
  });

  it("rolls configuration back by appending a new version", async () => {
    const route = `${baseUrl}/configuration/rollback-test`;
    const publish = async (n: number) =>
      (
        await (
          await fetch(route, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ settings: { n } }),
          })
        ).json()
      ).revision;
    const first = await publish(7);
    const second = await publish(8);
    const target = `${route}/rollback/${first}`;
    expect(
      (await fetch(`${target}?environment=other`, { method: "POST" })).status,
    ).toBe(404);
    const result = await (await fetch(target, { method: "POST" })).json();
    expect(result.revision).toBeGreaterThan(second);
    expect(await (await fetch(route)).json()).toEqual({
      revision: result.revision,
      settings: { n: 7 },
    });
    expect(await (await fetch(`${route}/versions`)).json()).toEqual([
      first,
      second,
      result.revision,
    ]);
  });

  it("evaluates boolean configuration flags per environment and defaults to disabled", async () => {
    const route = `${baseUrl}/configuration/flags-test`;
    const publish = (flags: unknown) =>
      fetch(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { flags } }),
      });
    for (const invalid of [{ beta: "false" }, [true], null])
      expect((await publish(invalid)).status).toBe(400);
    const { revision } = await (
      await publish({ beta: true, canary: false })
    ).json();
    const read = async (name: string) =>
      await (await fetch(`${route}/flags/${name}`)).json();
    expect(await read("beta")).toEqual({ revision, enabled: true });
    for (const name of ["canary", "absent", "beta?environment=stage"])
      expect((await read(name)).enabled).toBe(false);
  });

  it("validates a configuration schema before proposing a change", async () => {
    const route = `${baseUrl}/configuration/schema-test`;
    const publish = (settings: unknown, env = "prod") =>
      fetch(`${route}?environment=${env}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings }),
      });
    const before = app.get(RaftNode).getCommitIndex();
    for (const bad of [
      {},
      { workers: 0 },
      { workers: "1" },
      { workers: 1, extra: true },
    ])
      expect((await publish(bad)).status).toBe(400);
    expect(app.get(RaftNode).getCommitIndex()).toBe(before);
    expect((await publish({ workers: 1 })).status).toBe(201);
    expect((await publish({ workers: 0 }, "dev")).status).toBe(201);
  });

  it("streams the current configuration then only the selected environment", async () => {
    const route = `${baseUrl  }/configuration/live-test`;
    const publish = async (env: string, n: number) =>
      fetch(`${route  }?environment=${  env}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { n } }),
      });
    await publish("prod", 11);
    const stream = await fetch(`${route  }/watch?environment=prod`, {
      signal: AbortSignal.timeout(4500),
    });
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (part: string) => {
      while (!text.includes(part)) {
        const { done, value } = await reader.read();
        if (done) throw new Error("SSE ended");
        text += decoder.decode(value, { stream: true });
      }
    };
    try {
      await until('"n":11');
      await publish("dev", 12);
      await publish("prod", 13);
      await until('"n":13');
      expect(text).not.toContain('"n":12');
      expect(text.match(/event: configuration/g)).toHaveLength(2);
    } finally {
      await reader.cancel();
    }
  });
});
