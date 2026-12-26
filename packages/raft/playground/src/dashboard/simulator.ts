type Role = "follower" | "candidate" | "leader";
type Request = "vote" | "grant" | "append" | "ack";
interface Entry {
  term: number;
  value: number;
}
interface Replica {
  term: number;
  role: Role;
  vote: number;
  log: Entry[];
  commit: number;
  votes: Set<number>;
  deadline: number;
  online: boolean;
}
interface Packet {
  at: number;
  kind: Request;
  term: number;
  from: number;
  to: number;
  log: Entry[];
  commit: number;
}
export interface Scenario {
  seed: number;
  steps: number;
  loss: number;
  maxDelay: number;
  reverseTies: boolean;
}

// A fixed three-voter model. Append carries the complete prefix to model catch-up in one delivery.
export function simulate(options: Scenario) {
  const { seed, steps, loss, maxDelay, reverseTies } = options;
  if (
    ![seed, steps, loss, maxDelay].every(Number.isSafeInteger) ||
    seed < 0 ||
    seed > 0xffffffff ||
    steps < 1 ||
    steps > 500 ||
    loss < 0 ||
    loss > 100 ||
    maxDelay < 1 ||
    maxDelay > 30 ||
    typeof reverseTies !== "boolean"
  )
    throw new Error("Invalid scenario");
  let randomState = seed;
  function random(n: number) {
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    return Math.floor((randomState / 4294967296) * n);
  }
  let now = 0;
  let nextValue = 0;
  const nodes: Replica[] = Array.from({ length: 3 }, () => ({
    term: 0,
    role: "follower",
    vote: -1,
    log: [],
    commit: 0,
    votes: new Set<number>(),
    deadline: 5 + random(6),
    online: true,
  }));
  const schedule = new Map<number, Packet[]>();
  const frames = [];
  const elected = new Map<number, number>();
  const committed = new Map<number, Entry>();
  const issues = new Set<string>();
  let events: string[] = [];
  let isolated = -1;
  function reset(node: Replica) {
    node.deadline = now + 5 + random(6);
  }
  function send(
    from: number,
    to: number,
    kind: Request,
    log: Entry[] = nodes[from].log,
  ) {
    const source = nodes[from];
    if (random(100) < loss) {
      events.push(`Drop ${kind} ${from} → ${to}`);
      return;
    }
    const at = now + 1 + random(maxDelay);
    const queue = schedule.get(at) ?? [];
    queue.push({
      at,
      kind,
      from,
      to,
      term: source.term,
      log: log.slice(),
      commit: source.commit,
    });
    schedule.set(at, queue);
  }
  function broadcast(i: number, kind: Request) {
    for (let j = 0; j < 3; j++) if (i !== j) send(i, j, kind);
  }
  function deliver({ from, to, kind, term, log, commit }: Packet) {
    const target = nodes[to];
    if (!target.online || isolated === from || isolated === to) {
      events.push(`Blocked ${kind} ${from} → ${to}`);
      return;
    }
    events.push(`${kind} ${from} → ${to} T${term}`);
    if (target.term > term) return;
    if (term > target.term) {
      target.term = term;
      target.role = "follower";
      target.vote = -1;
      reset(target);
    }
    switch (kind) {
      case "vote": {
        const last = log.at(-1)?.term ?? 0;
        const local = target.log.at(-1)?.term ?? 0;
        if (
          (target.vote === -1 || target.vote === from) &&
          (last > local || (last === local && log.length >= target.log.length))
        ) {
          target.vote = from;
          reset(target);
          send(to, from, "grant");
        }
        break;
      }
      case "grant":
        if (target.role !== "candidate") break;
        target.votes.add(from);
        if (target.votes.size >= 2) {
          if (elected.has(term) && elected.get(term) !== to)
            issues.add(`Multiple leaders T${  term}`);
          elected.set(term, to);
          for (const [index, entry] of committed)
            if (entry.term < term && target.log[index] !== entry)
              issues.add(`Leader missing committed entry ${  index + 1}`);
          target.role = "leader";
          events.push(`Leader ${to} T${term}`);
          broadcast(to, "append");
        }
        break;
      case "append": {
        target.role = "follower";
        reset(target);
        for (let i = 0; i < log.length; i++) {
          if (target.log[i]?.term === log[i].term) continue;
          if (i < target.commit)
            issues.add(`Overwrite committed index ${  i + 1}`);
          target.log.splice(i, target.log.length - i, ...log.slice(i));
          break;
        }
        target.commit = Math.max(target.commit, Math.min(commit, log.length));
        send(to, from, "ack", log);
        break;
      }
      case "ack":
        if (
          target.role === "leader" &&
          log.length > target.commit &&
          log.at(-1)?.term === term &&
          log.at(-1) === target.log[log.length - 1]
        ) {
          // One follower plus the leader constitutes a majority here.
          target.commit = log.length;
          events.push(`Commit #${log.length} on ${to}`);
        }
    }
  }
  for (now = 1; now <= steps; now++) {
    events = [];
    if (now % 29 === 0) {
      isolated = isolated < 0 ? random(3) : -1;
      events.push(isolated < 0 ? "Heal" : `Isolate ${  isolated}`);
    }
    if (now % 41 === 0) {
      const i = nodes.findIndex((n) => !n.online);
      const id = i < 0 ? random(3) : i;
      const n = nodes[id];
      n.online = !n.online;
      n.role = "follower";
      reset(n);
      events.push((n.online ? "Restart " : "Stop ") + id);
    }
    const due = schedule.get(now) ?? [];
    schedule.delete(now);
    for (const packet of reverseTies ? due.reverse() : due) deliver(packet);
    nodes.forEach((node, i) => {
      if (!node.online) return;
      if (node.role === "leader") {
        if (now % 5 === 0) {
          node.log.push({ term: node.term, value: ++nextValue });
          events.push(`Propose ${  nextValue  } on ${  i}`);
        }
        if (now % 2 === 0 || now % 5 === 0) broadcast(i, "append");
      } else if (now >= node.deadline) {
        node.term++;
        node.vote = i;
        node.role = "candidate";
        node.votes = new Set([i]);
        reset(node);
        events.push(`Candidate ${i} T${node.term}`);
        broadcast(i, "vote");
      }
      for (let index = 0; index < node.commit; index++) {
        const entry = node.log[index];
        if (!entry || (committed.has(index) && committed.get(index) !== entry))
          issues.add(`Conflicting commit #${  index + 1}`);
        else committed.set(index, entry);
      }
    });
    frames.push({
      time: now,
      events,
      isolated,
      nodes: nodes.map((n) => ({
        role: n.role,
        online: n.online,
        term: n.term,
        commit: n.commit,
        log: n.log.map((e) => e.value),
      })),
      issues: [...issues],
    });
  }
  return frames;
}
