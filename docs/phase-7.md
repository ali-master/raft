
# Phase 7 · Developer tools

The ESM packages under `ecosystem/` are local Bun workspaces. Run `bun install --frozen-lockfile` at the root and build the workspace before testing. In each package run `bun run build` then `bun run test`. The checks import the public entry point and exercise emitted JavaScript. Use Node 22.22+ or Bun 1.5 as indicated. No registry publication is required.

## @usex/raft-cli

Start the [local Observatory](phase-5.md) on a disposable cluster. Set `RAFT_URL` to its loopback origin if different from `http://127.0.0.1:3210`. Run `node ecosystem/cli/dist/cli.js status` for JSON or use the installed `raft` executable. Redirects and remote URLs are rejected. Only use this with a trusted local server.

Commands that affect the session require a final `--confirm`. Use `raft transfer node-2 --confirm` or `raft snapshot --confirm`. The commands `start` and `stop` take a node ID. The commands `fail-leader` and `heal` act on the cluster. Server-side readiness, busy and observation-only checks still apply. On a timeout read status before retrying. The CLI test uses a loopback HTTP server. A live five-node smoke test also read status and created a snapshot.
