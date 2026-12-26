import { randomBytes } from "node:crypto";
import process from "node:process";
import { Readable } from "node:stream";
import { S3 } from "@aws-sdk/client-s3";
import { it, expect } from "vitest";
import { S3Backup, AtRestKeys } from "../../src";
import { encodeArchive } from "../../src/persistence/recovery-archive";

const bytes = encodeArchive({
  clusterId: "orders",
  appliedIndex: 2,
  baseIndex: 2,
  snapshot: Buffer.from("one").toString("base64"),
  entries: [],
});
const node = {
  async exportArchive() {
    return bytes;
  },
};
const keys = new AtRestKeys("backup", { backup: randomBytes(32) });

it("authenticates cluster and key and rejects tampering before restore", async () => {
  let object = Buffer.alloc(0) as Buffer;
  const store = new S3Backup(
    {
      async putObject({ Body, IfNoneMatch }) {
        expect(IfNoneMatch).toBe("*");
        object = Body;
      },
      async getObject() {
        return {
          Body: Readable.from([object.subarray(0, 3), object.subarray(3)]),
        };
      },
    },
    keys,
  );
  expect((await store.upload(node, "bucket", "day1")).appliedIndex).toBe(2);
  expect(object.toString()).not.toContain("orders");
  expect(await store.download("bucket", "day1", "orders")).toEqual(bytes);
  await expect(store.download("bucket", "day1", "other")).rejects.toThrow();
  await expect(store.download("bucket", "day2", "orders")).rejects.toThrow();
  object[24] = object[24]! ^ 1;
  await expect(store.download("bucket", "day1", "orders")).rejects.toThrow();
});

it.runIf(process.env.RAFT_TEST_MINIO)(
  "round trips an immutable object using the AWS SDK",
  async () => {
    const client = new S3({
      endpoint: `http://127.0.0.1:${  Number(process.env.RAFT_TEST_MINIO)}`,
      forcePathStyle: true,
      region: "us-east-1",
      credentials: { accessKeyId: "testonly", secretAccessKey: "testonly123" },
    });
    const Bucket = `test-${  randomBytes(8).toString("hex")}`;
    try {
      await client.createBucket({ Bucket });
      const store = new S3Backup(client, keys);
      await store.upload(node, Bucket, "one");
      await expect(store.upload(node, Bucket, "one")).rejects.toThrow();
      expect(await store.download(Bucket, "one", "orders")).toEqual(bytes);
    } finally {
      client.destroy();
    }
  },
  20000,
);
