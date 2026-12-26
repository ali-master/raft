import { X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync, rmSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect, beforeAll, afterAll } from "vitest";
import { TcpTransport, MessageType } from "../../src";
import type { TcpTls } from "../../src";

const dir = mkdtempSync(join(tmpdir(), "raft-mtls-"));
function openssl(...args: string[]) {
  execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
}
function issue(id: string, ca = "ca", ip = "127.0.0.1"): TcpTls {
  openssl(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    `${id}.key`,
    "-subj",
    `/CN=${id}`,
    "-out",
    `${id}.csr`,
  );
  writeFileSync(
    join(dir, `${id}.ext`),
    `subjectAltName=IP:${ip}\nextendedKeyUsage=clientAuth,serverAuth\n`,
  );
  openssl(
    "x509",
    "-req",
    "-days",
    "1",
    "-in",
    `${id}.csr`,
    "-CA",
    `${ca}.pem`,
    "-CAkey",
    `${ca}.key`,
    "-CAcreateserial",
    "-extfile",
    `${id}.ext`,
    "-out",
    `${id}.pem`,
  );
  return {
    cert: readFileSync(join(dir, `${id}.pem`)),
    key: readFileSync(join(dir, `${id}.key`)),
    ca: readFileSync(join(dir, "ca.pem")),
  };
}
let a: TcpTls, b: TcpTls;
beforeAll(() => {
  for (const name of ["ca", "other"])
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
      "-subj",
      `/CN=${name}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    );
  a = issue("a");
  b = issue("b");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function rpc(
  client: TcpTls,
  server: TcpTls,
  receive = vi.fn(async () => ({ term: 1 })),
) {
  const endpoints = {
    a: { host: "127.0.0.1", port: 0 },
    b: { host: "127.0.0.1", port: 0 },
  };
  const sender = new TcpTransport("a", endpoints, undefined, undefined, client);
  const receiver = new TcpTransport(
    "b",
    endpoints,
    undefined,
    undefined,
    server,
  );
  try {
    await sender.start(async () => ({ term: 0 }));
    await receiver.start(receive);
    endpoints.b.port = receiver.port!;
    return await sender.request(
      {
        clusterId: "secure",
        from: "a",
        to: "b",
        type: MessageType.TIMEOUT_NOW_REQUEST,
        payload: { leaderId: "a", term: 1 },
      },
      AbortSignal.timeout(2000),
    );
  } finally {
    await Promise.all([sender.stop(), receiver.stop()]);
  }
}
it("authenticates both ends before delivering a TCP request", async () => {
  await expect(rpc(a, b)).resolves.toEqual({ term: 1 });
  const receive = vi.fn(async () => ({ term: 1 }));
  await expect(rpc(issue("stranger", "other"), b, receive)).rejects.toThrow();
  await expect(
    rpc(a, issue("wrong", "ca", "127.0.0.2"), receive),
  ).rejects.toThrow();
  expect(receive).not.toHaveBeenCalled();
});

it("binds client and server identities to distinct node certificates", async () => {
  const identities = {
    a: new X509Certificate(a.cert).fingerprint256,
    b: new X509Certificate(b.cert).fingerprint256,
  };
  const client = { ...a, identities };
  const server = { ...b, identities };
  await expect(rpc(client, server)).resolves.toEqual({ term: 1 });
  const impostor = issue("different");
  const receive = vi.fn(async () => ({ term: 1 }));
  await expect(rpc(impostor, server, receive)).rejects.toThrow();
  await expect(rpc(client, impostor, receive)).rejects.toThrow("identity");
  await expect(
    rpc(
      { ...a, identities: { a: identities.a, b: identities.a } },
      server,
      receive,
    ),
  ).rejects.toThrow("identity");
  expect(receive).not.toHaveBeenCalled();
});

it("validates the candidate field for vote messages", async () => {
  const { parseRequest } = await import("../../src/network/wire");
  expect(() =>
    parseRequest({
      type: MessageType.VOTE_REQUEST,
      from: "a",
      to: "b",
      clusterId: "secure",
      payload: {
        term: 1,
        leaderId: "a",
        candidateId: "c",
        lastLogIndex: 0,
        lastLogTerm: 0,
      },
    }),
  ).toThrow("sender");
});
