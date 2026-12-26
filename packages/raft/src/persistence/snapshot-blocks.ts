import { randomUUID, createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { writeFile, rename, readFile, mkdir } from "node:fs/promises";

const magic = "RAFTB1\n";
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export async function stageSnapshot(
  file: string,
  encoded: Buffer,
  blockSize?: number,
) {
  if (!blockSize) return writeFile(file, encoded);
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
      if (!(await readFile(target)).equals(block))
        throw new Error("Damaged reusable snapshot block");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temp = `${target  }.${  randomUUID()  }.tmp`;
      await writeFile(temp, block);
      await rename(temp, target);
    }
  }
  await writeFile(file, magic + JSON.stringify({ header, parts }));
}

export async function readSnapshotFile(file: string): Promise<Buffer> {
  const encoded = await readFile(file);
  if (encoded.toString("utf8", 0, magic.length) !== magic) return encoded;
  const { header, parts } = JSON.parse(encoded.toString("utf8", magic.length));
  if (
    typeof header !== "string" ||
    !header.startsWith("RAFT1 ") ||
    !Array.isArray(parts)
  )
    throw new Error("Invalid snapshot block manifest");
  const chunks = [Buffer.from(header)];
  for (const id of parts) {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
      throw new Error("Invalid snapshot block ID");
    const block = await readFile(join(dirname(file), "snapshot-blocks", id));
    if (hash(block) !== id) throw new Error("Snapshot block checksum mismatch");
    chunks.push(block);
  }
  return Buffer.concat(chunks);
}
