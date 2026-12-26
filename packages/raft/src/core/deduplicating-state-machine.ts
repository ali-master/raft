import type { StateMachine } from "../types";
import { RaftValidationException, RaftStorageException } from "../exceptions";

export interface ClientRequest<T> {
  clientId: string;
  sequence: number;
  command: T;
}

function validSequence(id: unknown, sequence: unknown) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    typeof sequence === "number" &&
    Number.isSafeInteger(sequence) &&
    sequence > 0
  );
}

export class DeduplicatingStateMachine<T> implements StateMachine<
  ClientRequest<T>
> {
  private sequences = new Map<string, number>();
  constructor(private readonly inner: StateMachine<T>) {}

  validateCommand(request: ClientRequest<T>) {
    if (
      !validSequence(request?.clientId, request?.sequence) ||
      request.command === undefined
    )
      throw new RaftValidationException(
        "Expected a client ID, a positive sequence and a command",
      );
    this.inner.validateCommand?.(request.command);
  }

  async apply(request: ClientRequest<T>) {
    const { clientId, sequence, command } = request;
    if (sequence <= (this.sequences.get(clientId) ?? 0)) return;
    await this.inner.apply(command);
    this.sequences.set(clientId, sequence);
  }

  async getSnapshotData() {
    const data = await this.inner.getSnapshotData();
    const header = JSON.stringify({
      version: 1,
      sequences: [...this.sequences],
    });
    return Buffer.concat([Buffer.from(`${header  }\n`), data]);
  }

  async applySnapshot(data: Buffer) {
    const end = data.indexOf(10);
    if (end < 0)
      throw new RaftStorageException("Missing client sequence header");
    const header = JSON.parse(data.toString("utf8", 0, end));
    if (header?.version !== 1 || !Array.isArray(header.sequences))
      throw new RaftStorageException("Invalid client sequence header");
    const next = new Map<string, number>();
    for (const entry of header.sequences) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        !validSequence(entry[0], entry[1]) ||
        next.has(entry[0])
      )
        throw new RaftStorageException("Invalid client sequence");
      next.set(entry[0], entry[1]);
    }
    await this.inner.applySnapshot(data.subarray(end + 1));
    this.sequences = next;
  }
}
