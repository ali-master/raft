import { createHash } from "node:crypto";
import { RaftCommandType } from "../types";
import type { StateMachine, LogEntry } from "../types";
import { calculateChecksum } from "../utils/checksum";
import { RaftStorageException } from "../exceptions";

interface Archive {
  clusterId: string;
  baseIndex: number;
  appliedIndex: number;
  snapshot: string | null;
  entries: LogEntry[];
}

function digest(body: string) {
  return createHash("sha256").update(body).digest("hex");
}

export function encodeArchive(value: Archive): Buffer {
  const body = JSON.stringify(value);
  return Buffer.from(`RAFT-ARCHIVE-1 ${digest(body)}\n${body}`);
}

export function inspectArchive(bytes: Buffer): Archive {
  const end = bytes.indexOf(10);
  const body = bytes.toString("utf8", end + 1);
  if (
    end < 0 ||
    bytes.toString("utf8", 0, end) !== `RAFT-ARCHIVE-1 ${digest(body)}`
  )
    throw new RaftStorageException("Invalid archive checksum");
  const data = JSON.parse(body) as Archive;
  if (
    !data?.clusterId ||
    typeof data.clusterId !== "string" ||
    !Number.isSafeInteger(data.baseIndex) ||
    data.baseIndex < 0 ||
    !Number.isSafeInteger(data.appliedIndex) ||
    !Array.isArray(data.entries) ||
    data.entries.length !== data.appliedIndex - data.baseIndex ||
    (data.baseIndex === 0
      ? data.snapshot !== null
      : typeof data.snapshot !== "string" ||
        Buffer.from(data.snapshot, "base64").toString("base64") !==
          data.snapshot)
  )
    throw new RaftStorageException("Invalid recovery archive");
  for (const [i, entry] of data.entries.entries()) {
    if (
      entry?.index !== data.baseIndex + i + 1 ||
      !Object.values(RaftCommandType).includes(entry.commandType) ||
      entry.checksum !== calculateChecksum(entry.commandPayload)
    )
      throw new RaftStorageException("Incomplete archive history");
  }
  return data;
}

export async function recoverAt<T>(
  bytes: Buffer,
  target: StateMachine<T>,
  index?: number,
) {
  const archive = inspectArchive(bytes);
  const position = index ?? archive.appliedIndex;
  if (
    !Number.isSafeInteger(position) ||
    position < archive.baseIndex ||
    position > archive.appliedIndex
  )
    throw new RaftStorageException("Index outside retained history");
  if (archive.snapshot !== null)
    await target.applySnapshot(Buffer.from(archive.snapshot, "base64"));
  for (const entry of archive.entries) {
    if (entry.index > position) break;
    if (entry.commandType === RaftCommandType.APPLICATION)
      await target.apply(entry.commandPayload as T);
  }
  return { clusterId: archive.clusterId, index: position };
}

export async function recoverDisaster<M extends StateMachine<never>>(options: {
  clusterId: string;
  index: number;
  sources: readonly (() => Promise<Buffer>)[];
  create: () => Promise<M>;
  verify: (machine: M) => Promise<boolean>;
  discard: (machine: M) => Promise<void>;
}) {
  const { clusterId, index, sources } = options;
  if (
    !clusterId ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !sources.length
  )
    throw new RaftStorageException("Invalid disaster recovery plan");
  const errors: unknown[] = [];
  for (const [source, load] of sources.entries()) {
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await load());
      const archive = inspectArchive(bytes);
      if (
        archive.clusterId !== clusterId ||
        archive.baseIndex > index ||
        archive.appliedIndex < index
      )
        throw new RaftStorageException("Backup does not cover recovery point");
    } catch (error) {
      errors.push(error);
      continue;
    }
    const machine = await options.create();
    try {
      await recoverAt(bytes, machine, index);
      if ((await options.verify(machine)) !== true)
        throw new RaftStorageException("Recovery validation failed");
      return { machine, clusterId, index, source };
    } catch (error) {
      errors.push(error);
      await options.discard(machine);
    }
  }
  throw new AggregateError(
    errors,
    "No verified restore at the requested index",
  );
}
