import { randomUUID, createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { writeFile, rename, readFile, mkdir } from "node:fs/promises";

import type { AtRestKeys } from "./at-rest";

function stored(bytes: Buffer, purpose: string, keys?: AtRestKeys) {
  return keys?.seal(bytes, purpose) ?? bytes;
}
async function load(file: string, purpose: string, keys?: AtRestKeys) {
  const bytes = await readFile(file);
  if (keys) return keys.open(bytes.toString("utf8"), purpose);
  if (bytes.subarray(0, 5).toString() === "enc1:")
    throw new Error("Missing snapshot key");
  return bytes;
}

export async function readPartial(
  file: string,
  identity: string,
  keys?: AtRestKeys,
) {
  if (!keys) return readFile(file);
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const record of (await readFile(file, "utf8")).split("\n")) {
    if (!record) continue;
    const bytes = keys.open(record, `chunk:${identity}:${offset}`);
    chunks.push(bytes);
    offset += bytes.length;
  }
  return Buffer.concat(chunks);
}

const magic = "RAFTB1\n";
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export async function stageSnapshot(
  file: string,
  encoded: Buffer,
  blockSize?: number,
  keys?: AtRestKeys,
) {
  if (!blockSize) return writeFile(file, stored(encoded, "snapshot", keys));
  const dir = join(dirname(file), "snapshot-blocks");
  await mkdir(dir, { recursive: true });
  const start = encoded.indexOf(10) + 1;
  const header = encoded.toString("utf8", 0, start);
  const parts: string[] = [];
  for (let offset = start; offset < encoded.length; offset += blockSize) {
    const block = encoded.subarray(offset, offset + blockSize);
    const id = hash(block);
    const target = join(dir, id);
    parts.push(id);
    try {
      if (!(await load(target, `block:${  id}`, keys)).equals(block))
        throw new Error("Damaged reusable snapshot block");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temp = `${target}.${randomUUID()}.tmp`;
      await writeFile(temp, stored(block, `block:${  id}`, keys));
      await rename(temp, target);
    }
  }
  await writeFile(
    file,
    stored(
      Buffer.from(magic + JSON.stringify({ header, parts })),
      "snapshot",
      keys,
    ),
  );
}

export async function readSnapshotFile(
  file: string,
  keys?: AtRestKeys,
): Promise<Buffer> {
  const encoded = await load(file, "snapshot", keys);
  if (encoded.toString("utf8", 0, magic.length) !== magic) return encoded;
  const { header, parts } = JSON.parse(encoded.toString("utf8", magic.length));
  if (
    typeof header !== "string" ||
    !header.startsWith("RAFT1 ") ||
    !Array.isArray(parts)
  )
    throw new Error("Invalid snapshot block manifest");
  const chunks: Buffer[] = [Buffer.from(header)];
  for (const id of parts) {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
      throw new Error("Invalid snapshot block ID");
    const block = await load(
      join(dirname(file), "snapshot-blocks", id),
      `block:${  id}`,
      keys,
    );
    if (hash(block) !== id) throw new Error("Snapshot block checksum mismatch");
    chunks.push(block);
  }
  return Buffer.concat(chunks);
}
