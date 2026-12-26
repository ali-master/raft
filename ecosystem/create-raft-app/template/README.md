# Embedded counter

Use Node 22.22 or later with Bun installed. Run `bun start` twice, one process at a time. Each run elects a single local voter, appends an increment, reads the committed counter and shuts down. Files under data persist across runs. Keep them private.

The core distribution is vendored in vendor/raft so the starter works before publication. Review dependency updates manually. A single voter cannot tolerate disk loss. For a cluster give each process its own directory, configure fixed addresses and voter IDs, use authenticated transport and let the nodes elect a leader naturally.
