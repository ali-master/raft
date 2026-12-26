export interface StateMachine<TCommand = unknown> {
  validateCommand?: (command: TCommand) => void;
  apply: (command: TCommand) => Promise<void>;
  getSnapshotData: () => Promise<Buffer>;
  applySnapshot: (data: Buffer) => Promise<void>;
}
