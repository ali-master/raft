import type { StateMachine } from "@usex/raft";

export class AtomicStateMachine<S, C> implements StateMachine<C[]> {
  private state: S;
  constructor(
    initial: S,
    private readonly reduce: (draft: S, command: C) => boolean,
    private readonly validate?: (command: C) => void,
  ) {
    this.state = structuredClone(initial);
  }
  view() {
    return structuredClone(this.state);
  }
  validateCommand(commands: C[]) {
    if (!Array.isArray(commands) || !commands.length)
      throw new TypeError("Expected a nonempty command array");
    for (const command of commands) this.validate?.(command);
  }
  async apply(commands: C[]) {
    this.validateCommand(commands);
    const draft = this.view();
    for (const command of commands)
      if (!this.reduce(draft, structuredClone(command))) return;
    this.state = draft;
  }
  async getSnapshotData() {
    return Buffer.from(JSON.stringify(this.state));
  }
  async applySnapshot(data: Buffer) {
    this.state = JSON.parse(data.toString("utf8"));
  }
}
