import type { AtRestKeys } from "./at-rest";
import { inspectArchive } from "./recovery-archive";

interface ObjectId {
  Bucket: string;
  Key: string;
}

interface ObjectStore {
  putObject: (
    input: ObjectId & { Body: Buffer; IfNoneMatch: string },
  ) => Promise<unknown>;
  getObject: (input: ObjectId) => Promise<{ Body?: object }>;
}

const limit = 128 * 1024 * 1024;

export class S3Backup {
  constructor(
    private readonly client: ObjectStore,
    private readonly keys: AtRestKeys,
  ) {}

  async upload(
    node: { exportArchive: () => Promise<Buffer> },
    bucket: string,
    key: string,
  ) {
    const bytes = await node.exportArchive();
    const { clusterId, appliedIndex, baseIndex } = inspectArchive(bytes);
    const Body = Buffer.from(
      this.keys.seal(bytes, JSON.stringify(["backup", clusterId, key])),
    );
    if (Body.length > limit) throw new Error("Backup exceeds size limit");
    await this.client.putObject({
      Bucket: bucket,
      Key: key,
      Body,
      IfNoneMatch: "*",
    });
    return { clusterId, baseIndex, appliedIndex };
  }

  async download(bucket: string, key: string, clusterId: string) {
    const { Body } = await this.client.getObject({ Bucket: bucket, Key: key });
    if (!Body || !(Symbol.asyncIterator in Body))
      throw new Error("Expected streaming backup body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of Body as AsyncIterable<unknown>) {
      if (!(chunk instanceof Uint8Array))
        throw new Error("Invalid backup chunk");
      size += chunk.byteLength;
      if (size > limit) throw new Error("Backup exceeds size limit");
      chunks.push(chunk);
    }
    const bytes = this.keys.open(
      Buffer.concat(chunks).toString(),
      JSON.stringify(["backup", clusterId, key]),
    );
    if (inspectArchive(bytes).clusterId !== clusterId)
      throw new Error("Wrong backup cluster");
    return bytes;
  }
}
