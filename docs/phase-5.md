
# Phase 5 · Observatory

Start a disposable Redis instance using the playground configuration, then run `bun run --cwd packages/raft/playground dashboard`. Open the loopback URL printed at startup. Use disposable clusters for fault injection. Run `bun run --cwd packages/raft/playground test` for the dashboard models, assets and HTTP boundaries, and `node_modules/.bin/tsc --noEmit -p packages/raft/playground` for the UI types.

## Time travel

Drag **Time travel** left to inspect an earlier cluster state. Return to live with the button or rightmost position. The browser samples up to 120 frames roughly once a second and on status changes. Selecting a frame pins the window while live capture continues. The view hides mutation controls, drops animated packets and excludes events beyond the frame's sequence. It does not roll back the cluster or cancel operations already submitted. Session changes and page reloads discard history. The event feed is separately bounded, so older frames can have gaps. The time travel test covers sampling, eviction, session changes, event bounds and read-only state.

## Election replay

Open **Election replay**, choose **First**, then step through vote requests, responses and role transitions. **Follow latest** resumes tracking. Selection uses the event ID, so new arrivals leave the selected step in place until it expires. For a stable feed use time travel first. Sequence is the dashboard's observation order. Missing events or votes outside the retained feed cannot be inferred. The election replay test checks ordering across terms, heartbeat exclusion and preservation of the live feed.
