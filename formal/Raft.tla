------------------------------- MODULE Raft -------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Nodes, MaxTerm, Quorum
VARIABLES term, voted, leaders, log, committed
vars == <<term, voted, leaders, log, committed>>

\* One slot. Each possible entry is identified by its proposing term and leader.
Empty == <<0, 0>>
Entries == (1..MaxTerm) \X Nodes
Init ==
    /\ term = [n \in Nodes |-> 0]
    /\ voted = [n \in Nodes |-> 0]
    /\ leaders = {}
    /\ log = [n \in Nodes |-> Empty]
    /\ committed = {}

Campaign(c) ==
    /\ term[c] < MaxTerm
    /\ term' = [term EXCEPT ![c] = @ + 1]
    /\ voted' = [voted EXCEPT ![c] = c]
    /\ UNCHANGED <<leaders, log, committed>>

Grant(n,c) ==
    /\ voted[c] = c
    /\ term[n] < term[c]
    /\ log[n][1] <= log[c][1]
    /\ term' = [term EXCEPT ![n] = term[c]]
    /\ voted' = [voted EXCEPT ![n] = c]
    /\ UNCHANGED <<leaders, log, committed>>

Elect(c) ==
    /\ voted[c] = c
    /\ Cardinality({n \in Nodes : term[n] = term[c] /\ voted[n] = c}) >= Quorum
    /\ leaders' = leaders \cup {<<term[c], c>>}
    /\ UNCHANGED <<term, voted, log, committed>>

IsLeader(c) == <<term[c], c>> \in leaders
Propose(c) ==
    /\ IsLeader(c)
    /\ log[c] = Empty
    /\ log' = [log EXCEPT ![c] = <<term[c], c>>]
    /\ UNCHANGED <<term, voted, leaders, committed>>

Replicate(c,n) ==
    /\ IsLeader(c)
    /\ term[c] >= term[n]
    /\ log[c] # Empty
    /\ log' = [log EXCEPT ![n] = log[c]]
    /\ term' = [term EXCEPT ![n] = term[c]]
    /\ voted' = IF term[c] > term[n] THEN [voted EXCEPT ![n] = 0] ELSE voted
    /\ UNCHANGED <<leaders, committed>>

Commit(c) ==
    /\ IsLeader(c)
    /\ log[c][1] = term[c]
    /\ Cardinality({n \in Nodes : log[n] = log[c]}) >= Quorum
    /\ committed' = committed \cup {log[c]}
    /\ UNCHANGED <<term, voted, leaders, log>>

Next == \E c \in Nodes :
    \/ Campaign(c) \/ Elect(c) \/ Propose(c) \/ Commit(c)
    \/ \E n \in Nodes : Grant(n,c) \/ Replicate(c,n)
    \/ UNCHANGED vars

TypeOK ==
    /\ term \in [Nodes -> 0..MaxTerm]
    /\ voted \in [Nodes -> Nodes \cup {0}]
    /\ leaders \subseteq Entries
    /\ log \in [Nodes -> Entries \cup {Empty}]
    /\ committed \subseteq Entries
ElectionSafety == \A t \in 1..MaxTerm : Cardinality({e \in leaders : e[1] = t}) <= 1
StateMachineSafety == Cardinality(committed) <= 1
LeaderCompleteness == \A e \in committed : \A c \in Nodes :
    (IsLeader(c) /\ term[c] > e[1]) => log[c] = e
=============================================================================
