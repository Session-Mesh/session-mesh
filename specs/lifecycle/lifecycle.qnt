// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Session lifecycle of Session Mesh: a bounded model of the web server's lifecycle flows
// (new, adopt, kill, restart in place, replacement by a standby session, legacy and native
// account switch with the input fence, page and exact restore, the session-action request,
// decision, execution and fence recovery), of the PTY host and of the agent processes, with
// crashes of every actor and failures of every durable write.
//
// One step is one PTY-host request, one durable write or one environment event, as in the
// ordered effect traces of the OCaml ports (ocaml/g7b). specs/lifecycle/README.md maps each
// action to its server.py function and OCaml function, and lists what is abstracted.
module lifecycle {
  // ------------------------------------------------------------------ universe

  pure val NAMES = Set("n1", "n2")
  pure val CONVS = Set("c1", "c2", "c3")
  // The request-level replay creates one more conversation (see stepScenario); the invariants
  // range over all of them.
  pure val ALL_CONVS = CONVS.union(Set("c4"))
  pure val ACCTS = Set("A", "B")
  pure val TABS = Set("t1", "t2")
  pure val REQS = Set(1, 2)
  pure val EXT = "ext"   // a process outside the mesh (adopt)
  pure val MAX_MAIL = 2

  // ------------------------------------------------------------------ state

  // A PTY-host session. inc: the incarnation (the host's created), moved by stop_agent_if;
  // rcpt: the creation receipt, fixed for the terminal's life; conv/acct: the conversation and
  // account the session runs (its meta); fence: the switch input fence (0: none); nonce: meta nonce;
  // reg: the incarnation the identity-registry entry of the session's conversation is bound to
  // (respawn.claim_identity, see registryHolds).
  type Term = { live: bool, inc: int, rcpt: int, conv: str, acct: str, fence: int, nonce: int, reg: int }

  // An agent process. at: a session name or EXT. fg: holds its terminal's foreground; a process
  // with fg = false outlived an uncertain stop, detached from the terminal.
  type Proc = { pid: int, conv: str, acct: str, at: str, inc: int, fg: bool }

  // A restore offer (a snapshot entry of a session lost with its PTY host), with its restore
  // intent (the nonce of a guarded restore, 0: none).
  type Offer = { present: bool, conv: str, acct: str, inc: int, intent: int }

  // The lifecycle operation in flight in the web server (lost when it crashes).
  type Op = {
    kind: str,         // idle, restart, lswitch, nswitch, replace, exact, page, adopt
    phase: str,
    name: str,         // the session (or the offer) acted on
    to: str,           // standby or created session name
    conv: str,
    src: str,          // source account
    dst: str,          // target account
    inc: int,          // the incarnation the next host request names
    fence: int,
    nonce: int,
    req: int,          // the session-action request executing (0: an owner request)
    stopStarted: bool, // fence_state["stop_started"]
    stopRefused: bool, // fence_state["stop_refused"]
    signalled: bool,   // ghost: the host did signal the agent (ground truth)
    why: str,          // why the fence is released: clean, target, undone
  }

  // A session-action request (sessionrequests.py): none, pending, claimed, approved, rejected,
  // executing, completed, failed. execs: ghost, how many times execution began.
  type Req = { state: str, kind: str, name: str, conv: str, dst: str, tab: str, execs: int }

  // The private fence evidence of a native switch (switch-fences/<sha256(request)>.json).
  type FenceFile = { present: bool, name: str, rcpt: int, fence: int }

  // An agent-mail wake addressed to one session incarnation. origin (ghost): the incarnation it
  // was first addressed to, before any restore carried it.
  type Mail = { name: str, inc: int, origin: int }

  // The board of a session name (board.json keys boards by name): the incarnation it belongs to
  // (0: none) and, ghost, the incarnation it was written for.
  type Board = { inc: int, origin: int }

  // The last kill_if (ghost): the incarnation the request named, and the one it ended (0: none).
  type KillRecord = { target: int, ended: int }

  // What a replay observes from outside after a request-level step (see the replay section):
  // the live sessions by name, the offers by name, where each board and each wake sits relative
  // to the session of its name, and the outcome class of the request. No incarnation number:
  // "live" is the name's live incarnation, "offer" the offered one, "other" any other.
  type LiveView = { conv: str, labelled: bool }
  type OfferView = { conv: str, marked: bool }
  type View = {
    live: str -> LiveView,
    offers: str -> OfferView,
    boards: str -> str,
    mail: Set[(str, str)],
    outcome: List[str],   // the class of each request of the step, in order
  }

  type St = {
    hostUp: bool,
    webUp: bool,
    clock: int,                  // fresh ids: incarnations, receipts, nonces, fences, pids
    term: str -> Term,
    procs: Set[Proc],
    disk: Set[(str, str)],       // transcripts: (conversation, account)
    offers: str -> Offer,
    op: Op,
    reqs: int -> Req,
    fences: int -> FenceFile,
    held: Set[str],              // in memory: offers held after an uncertain creation (hold_offer)
    recent: Set[str],            // in memory: conversations just started (remember_conversations)
    inspect: Set[str],           // conversations the owner was told to inspect before acting
    mail: Set[Mail],
    owned: Set[str],             // conversations a mesh session has run
    released: Set[str],          // conversations the owner let go (kill, discard)
    exactNonces: Set[int],       // nonces minted by guarded restores
    staleOk: Set[int],           // intents allowed to outlive their session (see intentWithdrawn)
    earlyRelease: bool,          // ghost: a fence released after a signal, before an outcome
    staleDelivered: bool,        // ghost: a wake reached a process of another incarnation
    events: Set[str],            // milestones, for the reachability witnesses
    // HOLDER_SURVIVES_RESTART, fixed by the init action and never written by a step. true: the
    // OCaml design, the registry entry moves to the new incarnation with stop_agent_if; false: the
    // Python reference semantics, the entry stays bound to the old incarnation until an agent starts
    // in the new one. See registryHolds and stopAgentWith.
    holderSurvivesRestart: bool,
    boards: str -> Board,
    labels: Set[int],            // incarnations whose organisation carries a label (organize)
    restoredFrom: Set[(int, int)], // ghost: (offered incarnation, a session restored from it), transitive
    ended: Set[int],             // ghost: incarnations killed through the mesh, and offers discarded
    lastKill: KillRecord,        // ghost
    view: View,                  // the replay's observation, set by the request-level steps only
    replayStep: int,             // how many request-level steps ran (the scenario's position)
  }

  var s: St

  // ------------------------------------------------------------------ constants and helpers

  pure val IDLE: Op = {
    kind: "idle", phase: "", name: "", to: "", conv: "", src: "", dst: "", inc: 0, fence: 0,
    nonce: 0, req: 0, stopStarted: false, stopRefused: false, signalled: false, why: "",
  }
  pure val NO_TERM: Term = { live: false, inc: 0, rcpt: 0, conv: "", acct: "", fence: 0, nonce: 0, reg: 0 }
  pure val NO_OFFER: Offer = { present: false, conv: "", acct: "", inc: 0, intent: 0 }
  pure val NO_REQ: Req = { state: "none", kind: "", name: "", conv: "", dst: "", tab: "", execs: 0 }
  pure val NO_PROC: Proc = { pid: 0, conv: "", acct: "", at: "", inc: 0, fg: false }
  pure val NO_FENCE: FenceFile = { present: false, name: "", rcpt: 0, fence: 0 }
  pure val NO_BOARD: Board = { inc: 0, origin: 0 }
  pure val NO_KILL: KillRecord = { target: 0, ended: 0 }

  // The helpers on any state (the request-level steps of the replay compose the actions' pure
  // functions), then the same on the current state.
  pure def tOf(st: St, n: str): Term = st.term.get(n)
  pure def runningIn(st: St, c: str): bool = st.procs.exists(p => p.conv == c)
  // The registry-holder rule (respawn.claim_identity with `live`, same_incarnation, _among): an
  // active entry for c refuses a launch only while the incarnation it is bound to is listed by the
  // PTY host. An entry bound to an earlier `created` of a session that is still listed is no holder.
  pure def registryHoldsIn(st: St, c: str): bool =
    NAMES.exists(n => tOf(st, n).live and tOf(st, n).conv == c and tOf(st, n).reg == tOf(st, n).inc)
  // The holder seen by a launch: live_where (a process runs it, in the mesh or outside) or the
  // identity registry. Every launch of an existing conversation is guarded by it.
  pure def holderVisibleIn(st: St, c: str): bool = runningIn(st, c) or registryHoldsIn(st, c)
  pure def freeNameIn(st: St, n: str): bool = not(tOf(st, n).live) and not(st.offers.get(n).present)
  pure def onDiskIn(st: St, c: str): bool = ACCTS.exists(a => st.disk.contains((c, a)))
  pure def opIsIn(st: St, k: str, ph: str): bool = st.webUp and st.op.kind == k and st.op.phase == ph
  pure def restoreBusyIn(st: St): bool = st.op.kind == "exact" or st.op.kind == "page"

  def T(n: str): Term = tOf(s, n)
  def fgAt(n: str): bool = s.procs.exists(p => p.at == n and p.fg)
  def running(c: str): bool = runningIn(s, c)
  def recorded(c: str): bool = NAMES.exists(n => T(n).live and T(n).conv == c)
  def offered(c: str): bool = NAMES.exists(n => s.offers.get(n).present and s.offers.get(n).conv == c)
  def registryHolds(c: str): bool = registryHoldsIn(s, c)
  def holderVisible(c: str): bool = holderVisibleIn(s, c)
  def freeName(n: str): bool = freeNameIn(s, n)
  def onDisk(c: str): bool = onDiskIn(s, c)
  def opIs(k: str, ph: str): bool = opIsIn(s, k, ph)
  def restoreBusy: bool = restoreBusyIn(s)

  pure def withEvent(st: St, ev: str): St =
    if (ev == "") st else { ...st, events: st.events.union(Set(ev)) }

  pure def own(st: St, c: str): St =
    if (c == "") st else { ...st, owned: st.owned.union(Set(c)), released: st.released.exclude(Set(c)) }

  // End the operation in flight; record the request's outcome; flag: the owner is told to
  // inspect the session before acting (operator_action, "inspect before another action").
  pure def finish(st: St, ok: bool, flag: bool, ev: str): St =
    val r = st.op.req
    val reqs2 = if (r == 0) st.reqs
                else st.reqs.set(r, { ...st.reqs.get(r), state: if (ok) "completed" else "failed" })
    val st2 = { ...st, op: IDLE, reqs: reqs2,
                inspect: if (flag) st.inspect.union(Set(st.op.conv)) else st.inspect }
    withEvent(st2, ev)

  pure def setTerm(st: St, n: str, t: Term): St = { ...st, term: st.term.set(n, t) }

  pure def dropAt(ps: Set[Proc], n: str): Set[Proc] = ps.filter(p => p.at != n)
  pure def dropFgAt(ps: Set[Proc], n: str): Set[Proc] = ps.filter(p => not(p.at == n and p.fg))
  pure def detachFgAt(ps: Set[Proc], n: str): Set[Proc] =
    ps.map(p => if (p.at == n and p.fg) { ...p, fg: false } else p)

  // A session the host creates: a shell, and the agent of conv when conv is not "".
  pure def created(st: St, n: str, c: str, a: str): St =
    val t = { live: true, inc: st.clock, rcpt: st.clock, conv: c, acct: a, fence: 0, nonce: st.clock,
              reg: st.clock }
    val p = { pid: st.clock, conv: c, acct: a, at: n, inc: st.clock, fg: true }
    val st2 = { ...setTerm(st, n, t), clock: st.clock + 1,
                procs: if (c == "") st.procs else st.procs.union(Set(p)) }
    own(st2, c)

  // start_if on the incarnation the stop left: the line starts the agent at an idle shell; with an
  // agent in the foreground it is typed into that agent and starts nothing. Either way an agent runs
  // the conversation in this incarnation, and its hook or the next listing binds the registry entry
  // to it (reg).
  pure def startedInPlace(st: St, n: str, c: str, a: str, inc: int): St =
    val busy = st.procs.exists(p => p.at == n and p.fg)
    val p = { pid: st.clock, conv: c, acct: a, at: n, inc: inc, fg: true }
    val t = st.term.get(n)
    { ...setTerm(st, n, { ...t, acct: a, reg: t.inc }), clock: st.clock + 1,
      procs: if (busy) st.procs else st.procs.union(Set(p)) }

  // ------------------------------------------------------------------ init

  pure val INIT: St = {
      hostUp: true,
      webUp: true,
      clock: 10,
      term: NAMES.mapBy(n => if (n == "n1")
        { live: true, inc: 1, rcpt: 1, conv: "c1", acct: "A", fence: 0, nonce: 1, reg: 1 } else NO_TERM),
      procs: Set(
        { pid: 1, conv: "c1", acct: "A", at: "n1", inc: 1, fg: true },
        { pid: 2, conv: "c2", acct: "A", at: EXT, inc: 0, fg: true }),
      disk: Set(("c1", "A"), ("c2", "A")),
      offers: NAMES.mapBy(n => NO_OFFER),
      op: IDLE,
      reqs: REQS.mapBy(r => NO_REQ),
      fences: REQS.mapBy(r => NO_FENCE),
      held: Set(),
      recent: Set(),
      inspect: Set(),
      mail: Set(),
      owned: Set("c1"),
      released: Set(),
      exactNonces: Set(),
      staleOk: Set(),
      earlyRelease: false,
      staleDelivered: false,
      events: Set(),
      holderSurvivesRestart: true,
      boards: NAMES.mapBy(n => NO_BOARD),
      labels: Set(),
      restoredFrom: Set(),
      ended: Set(),
      lastKill: NO_KILL,
      view: { live: Map(), offers: Map(), boards: Map(), mail: Set(), outcome: ["initial"] },
      replayStep: 0,
  }

  // The OCaml design (HOLDER_SURVIVES_RESTART = true): every check of the full model and of the
  // switch flows starts here or at initSwitch.
  action init = all { s' = INIT }

  // The Python reference semantics of the registry holder (HOLDER_SURVIVES_RESTART = false).
  action initPythonHolder = all { s' = { ...INIT, holderSurvivesRestart: false } }

  // A focused start for the switch flows: request 1 is an approved native switch of n1 to B and
  // request 2 an approved legacy switch of n1 to B (the owner claimed and approved both).
  action initSwitch = all {
    s' = { ...INIT, reqs: REQS.mapBy(r => { state: "approved", kind: if (r == 1) "nswitch" else "lswitch",
                                            name: "n1", conv: "c1", dst: "B", tab: "t1", execs: 0 }) }
  }

  // ------------------------------------------------------------------ environment

  // The PTY host dies: every session and its processes end; the snapshot turns each session that
  // ran a conversation into a restore offer (an offer already there for that name is kept).
  pure def hostCrashF(st: St): St =
    val lostNonces = NAMES.filter(n => tOf(st, n).live).map(n => tOf(st, n).nonce)
    { ...st,
      hostUp: false,
      term: NAMES.mapBy(n => { ...tOf(st, n), live: false, fence: 0 }),
      procs: st.procs.filter(p => p.at == EXT),
      offers: NAMES.mapBy(n =>
        if (st.offers.get(n).present or not(tOf(st, n).live) or tOf(st, n).conv == "") st.offers.get(n)
        else { present: true, conv: tOf(st, n).conv, acct: tOf(st, n).acct, inc: tOf(st, n).inc, intent: 0 }),
      staleOk: st.staleOk.union(lostNonces),
    }

  action hostCrash = all { s.hostUp, s' = hostCrashF(s) }

  action hostRestart = all { not(s.hostUp), s' = { ...s, hostUp: true } }

  // The web server dies: the operation in flight and the in-memory sets are lost; durable state
  // (requests, fence files, snapshot, registry) stays.
  action webCrash = all {
    s.webUp,
    // an intent written for the lost restore stays; a retry answers restore-interrupted
    val lostIntent = if (s.op.kind == "exact") Set(s.op.nonce) else Set()
    s' = { ...s, webUp: false, op: IDLE, held: Set(), recent: Set(), staleOk: s.staleOk.union(lostIntent) }
  }

  // The next server process reports every request left executing as uncertain.
  action webRestart = all {
    not(s.webUp),
    val uncertain = REQS.filter(r => s.reqs.get(r).state == "executing").map(r => s.reqs.get(r).conv)
    s' = { ...s, webUp: true, inspect: s.inspect.union(uncertain) }
  }

  // An agent exits on its own (crash, /exit); its session stays, with its shell.
  action agentExit(pid: int): bool = all {
    s.procs.exists(p => p.pid == pid and p.fg),
    s' = { ...s, procs: s.procs.filter(p => p.pid != pid) }
  }

  // An agent-mail wake is queued for the current incarnation of a session.
  pure def enqueueMailF(st: St, n: str): St =
    { ...st, mail: st.mail.union(Set({ name: n, inc: tOf(st, n).inc, origin: tOf(st, n).inc })) }

  action enqueueMail(n: str): bool = all {
    T(n).live, s.mail.size() < MAX_MAIL,
    s' = enqueueMailF(s, n)
  }

  // A board is written for the current incarnation of a session (PUT /api/board/{name}).
  pure def writeBoardF(st: St, n: str): St =
    { ...st, boards: st.boards.set(n, { inc: tOf(st, n).inc, origin: tOf(st, n).inc }) }

  action writeBoard(n: str): bool = all {
    s.webUp, T(n).live, s.boards.get(n).inc == 0,
    s' = writeBoardF(s, n)
  }

  // api_organize (a label on a session): under the organisation lock, which a restore holds from
  // its first check to its end (restore_one, restore_exact), so never in the middle of one.
  pure def organizeF(st: St, n: str): St = { ...st, labels: st.labels.union(Set(tOf(st, n).inc)) }

  action organize(n: str): bool = all {
    s.webUp, s.hostUp, not(restoreBusy), T(n).live,
    s' = organizeF(s, n)
  }

  // The wake is delivered: the host types it only into the incarnation it names, never under a
  // fence.
  action deliverMail(m: Mail): bool = all {
    s.mail.contains(m),
    val t = T(m.name)
    val accepted = s.hostUp and t.live and t.inc == m.inc and t.fence == 0
    val stale = accepted and s.procs.exists(p => p.at == m.name and p.fg and p.inc != m.inc)
    val st = { ...s, mail: s.mail.exclude(Set(m)), staleDelivered: s.staleDelivered or stale }
    val staleRefused = s.hostUp and t.live and t.inc != m.inc
    s' = withEvent(st, if (staleRefused) "stale-mail-refused" else "")
  }

  // Ordinary input (the owner's keyboard) resumes the session's conversation at an idle shell.
  // The owner does not act on a conversation the server told them to inspect.
  action ownerTypeResume(n: str): bool = all {
    s.webUp, s.hostUp,
    val t = T(n)
    all {
      t.live, t.fence == 0, t.conv != "", not(fgAt(n)), not(s.inspect.contains(t.conv)),
      s.disk.contains((t.conv, t.acct)),
      s' = { ...setTerm(s, n, { ...t, reg: t.inc }), clock: s.clock + 1,
             procs: s.procs.union(Set({ pid: s.clock, conv: t.conv, acct: t.acct, at: n, inc: t.inc, fg: true })) }
    }
  }

  // The owner inspects: stops an agent an uncertain stop left running, then either keeps the
  // conversation where a session or offer holds it or lets it go.
  action ownerInspect(c: str): bool = all {
    s.inspect.contains(c),
    val st = { ...s, inspect: s.inspect.exclude(Set(c)),
               procs: s.procs.filter(p => not(p.conv == c and not(p.fg))) }
    s' = if (recorded(c) or offered(c) or running(c)) st else { ...st, released: st.released.union(Set(c)) }
  }

  // ------------------------------------------------------------------ new, history, kill, adopt

  // api_new: a new agent on a new conversation (the mesh chooses the id: _chosen_launch).
  pure def newSessionOk(st: St, n: str, c: str): bool =
    st.webUp and st.hostUp and freeNameIn(st, n) and not(onDiskIn(st, c)) and not(holderVisibleIn(st, c))
  pure def newSessionF(st: St, n: str, c: str, a: str): St =
    withEvent({ ...created(st, n, c, a), disk: st.disk.union(Set((c, a))) }, "new")

  action newSession(n: str, c: str, a: str): bool = all {
    newSessionOk(s, n, c),
    s' = newSessionF(s, n, c, a)
  }

  // api_history_resume: resume a conversation of the History in a new session, under the restore
  // lock (and the organisation lock, which no restart or switch takes). Refused while live_where
  // finds a process running it or the identity registry holds it for a listed incarnation
  // (_send_launch, claim_identity answers "held"), or while a restore or a previous resume just
  // started it (recent_conversations, HIST_RESUMING).
  action historyResume(n: str, c: str, a: str): bool = all {
    s.webUp, s.hostUp, not(restoreBusy), freeName(n), s.disk.contains((c, a)),
    not(holderVisible(c)), not(s.recent.contains(c)),
    s' = withEvent({ ...created(s, n, c, a), recent: s.recent.union(Set(c)) }, "history")
  }

  // api_kill: kill_if on the exact incarnation (the request names its `created`, i); the session
  // and its processes end, its board is removed, it is never offered again (forget_live), and the
  // owner lets the conversation go. Any other incarnation: 409, nothing happens. byName: the
  // mutant that ignores `created` (a name-only kill), for stepKillByName.
  pure def killF(st: St, n: str, i: int, byName: bool): St =
    val t = tOf(st, n)
    if (t.live and (t.inc == i or byName))
      val c = t.conv
      val st2 = { ...setTerm(st, n, { ...t, live: false, fence: 0 }), procs: dropAt(st.procs, n),
                  staleOk: st.staleOk.union(Set(t.nonce)),
                  boards: if (st.boards.get(n).inc == t.inc) st.boards.set(n, NO_BOARD) else st.boards,
                  ended: st.ended.union(Set(t.inc)), lastKill: { target: i, ended: t.inc } }
      withEvent(if (c == "") st2 else { ...st2, released: st2.released.union(Set(c)) }, "kill")
    else withEvent({ ...st, lastKill: { target: i, ended: 0 } }, if (t.live) "kill-refused" else "")

  action killWith(n: str, i: int, byName: bool): bool = all {
    s.webUp, s.hostUp, T(n).live,
    s' = killF(s, n, i, byName)
  }

  action kill(n: str, i: int): bool = killWith(n, i, false)

  // api_adopt (resume): SIGTERM the outside agent, then wait for it to end (_wait_dead).
  action adoptStop(p: Proc, dead: bool): bool = all {
    s.webUp, s.op.kind == "idle", s.hostUp,
    s.procs.contains(p), p.at == EXT,
    s' = if (dead) { ...s, procs: s.procs.exclude(Set(p)),
                     op: { ...IDLE, kind: "adopt", phase: "dead", conv: p.conv, src: p.acct } }
         else s   // "The process did not stop; nothing was restarted"
  }

  // _stop_and_relaunch: new_session resuming the conversation, once the old process is dead.
  action adoptStart(n: str, out: str): bool = all {
    opIs("adopt", "dead"),
    val c = s.op.conv
    if (not(s.hostUp) or not(freeName(n)) or holderVisible(c) or out == "refused")
      s' = finish(s, false, false, "")   // "restart it by hand"
    else if (out == "ok") s' = finish(created(s, n, c, s.op.src), true, false, "adopt-done")
    else s' = finish(created(s, n, c, s.op.src), false, false, "")   // reply lost, session created
  }

  // ------------------------------------------------------------------ restart, switches

  // Owner restart (relaunch_in_place without a switch) or legacy switch in place.
  action ownerRelaunch(n: str, kind: str, dst: str): bool = all {
    s.webUp, s.op.kind == "idle", s.hostUp,
    val t = T(n)
    all {
      t.live, t.conv != "", fgAt(n), not(s.inspect.contains(t.conv)),
      kind == "restart" or (kind == "lswitch" and dst != t.acct),
      s' = { ...s, op: { ...IDLE, kind: kind, phase: "ready", name: n, conv: t.conv, src: t.acct,
                         dst: if (kind == "restart") t.acct else dst, inc: t.inc } }
    }
  }

  // stop_agent_if (_stop_agent), with the server's reading of the reply.
  //   ok        the agent ended, the incarnation moved on
  //   refused   a refusal that precedes every signal: nothing happened
  //   uncGone   uncertain reply; the agent did end
  //   uncLinger uncertain reply; the agent survived the signals, detached from the terminal
  //   uncKept   uncertain reply; the agent ignored the signals and still holds the terminal
  //   late      the reply came too late; the listing shows the incarnation moved on
  // mutant: the deliberate defect, see stopAgentDefect.
  action stopAgentWith(out: str, mutant: bool): bool = all {
    s.webUp, s.op.kind.in(Set("restart", "lswitch", "nswitch")),
    s.op.phase == (if (s.op.kind == "nswitch") "fenced" else "ready"),
    val n = s.op.name
    val t = T(n)
    val fenced = s.op.kind == "nswitch"
    val matches = t.live and t.inc == s.op.inc and t.fence == s.op.fence and fgAt(n)
    val effective = if (matches) out else "stale"
    val moved = effective.in(Set("ok", "uncGone", "uncLinger", "late"))
    val signalled = effective.in(Set("ok", "uncGone", "uncLinger", "uncKept", "late"))
    val procs2 = if (effective.in(Set("ok", "uncGone", "late"))) dropFgAt(s.procs, n)
                 else if (effective == "uncLinger") detachFgAt(s.procs, n)
                 else s.procs
    // The registry entry of the conversation is bound to the incarnation that was stopped. The OCaml
    // design moves it to the new incarnation in the same step; the Python reference leaves it on the
    // old `created` (only _carry_arrangement follows the new one), so until an agent starts again
    // the entry is no holder for a launch (registryHolds).
    val reg2 = if (s.holderSurvivesRestart) s.clock else t.reg
    val t2 = if (moved) { ...t, inc: s.clock, reg: reg2 } else t
    val op2 = { ...s.op, stopStarted: true, signalled: signalled,
                inc: if (moved) s.clock else s.op.inc }
    val st = { ...setTerm(s, n, t2), procs: procs2, clock: s.clock + 1, op: op2 }
    val uncertain = effective.in(Set("uncGone", "uncLinger", "uncKept", "stale"))
    if (not(s.hostUp))
      // HostNotReached: nothing was sent; stop_started goes back to false
      s' = if (fenced) { ...s, op: { ...s.op, phase: "releasing", why: "clean" } }
           else finish(s, false, false, "")
    else if (effective == "ok")
      s' = { ...st, op: { ...op2, phase: "stopped" } }
    else if (effective == "refused")
      s' = if (fenced) { ...st, op: { ...op2, stopRefused: true, phase: "releasing", why: "clean" } }
           else finish(st, false, false, "")
    else if (uncertain and fenced and mutant)
      // DEFECT: the uncertain reply read as a refusal that preceded every signal
      s' = { ...st, op: { ...op2, stopRefused: true, phase: "releasing", why: "clean" } }
    else if (uncertain)
      // "Agent stop outcome uncertain; inspect the session before resuming"; under a fence:
      // NativeFenceRecoveryRequired, the fence and its evidence are kept
      s' = finish(st, false, true, "")
    else
      // late: _not_started_again; under a fence the outcome needs inspection (stop started)
      s' = finish(st, false, fenced, "")
  }

  action stopAgent(out: str): bool = stopAgentWith(out, false)
  action stopAgentDefect(out: str): bool = stopAgentWith(out, true)

  // The carry of a switch, between the stop and the target start (switch[1]).
  //   ok: the conversation is copied to the target account; clean: a closed refusal, nothing
  //   copied (the source restarts: AccountSwitchUndone); uncertain: an open refusal, a copy may
  //   remain (AccountSwitchRecoveryFailed).
  action carry(out: str, copied: bool): bool = all {
    s.webUp, s.op.kind.in(Set("lswitch", "nswitch")), s.op.phase == "stopped",
    val c = s.op.conv
    if (out == "ok") s' = { ...s, disk: s.disk.union(Set((c, s.op.dst))), op: { ...s.op, phase: "carried" } }
    else if (out == "clean") s' = { ...s, op: { ...s.op, phase: "undoing" } }
    else s' = finish({ ...s, disk: if (copied) s.disk.union(Set((c, s.op.dst))) else s.disk }, false, true, "")
  }

  // start_if of the target (_start_in_place, or after the carry). ctx: the target account context
  // changed before the launch (AccountContextChanged, Target_ready not obtained).
  action startTarget(out: str): bool = all {
    s.webUp,
    or { opIs("restart", "stopped"), s.op.kind.in(Set("lswitch", "nswitch")) and s.op.phase == "carried" },
    val n = s.op.name
    val t = T(n)
    val sw = s.op.kind != "restart"
    val accepted = s.hostUp and t.live and t.inc == s.op.inc and t.fence == s.op.fence
    val st = startedInPlace(s, n, s.op.conv, s.op.dst, s.op.inc)
    if (out == "ctx" and s.op.kind == "nswitch") s' = { ...s, op: { ...s.op, phase: "undoing" } }
    else if (out == "ctx") s' = finish(s, false, false, "")
    else if (accepted and out == "ok")
      s' = if (s.op.kind == "nswitch") { ...st, op: { ...st.op, phase: "releasing", why: "target" } }
           else finish(st, true, false, if (sw) "lswitch-done" else "restart-done")
    else if (accepted and out == "lost")
      // the host started the target but the reply was lost: AccountSwitchTargetStartUnconfirmed
      s' = finish(st, false, sw, "")
    else s' = finish(s, false, sw, "")
  }

  // Undo of a switch: start the source again under the source account.
  action undoStart(out: str): bool = all {
    s.webUp, s.op.kind.in(Set("lswitch", "nswitch")), s.op.phase == "undoing",
    val n = s.op.name
    val t = T(n)
    val accepted = s.hostUp and t.live and t.inc == s.op.inc and t.fence == s.op.fence
    val st = startedInPlace(s, n, s.op.conv, s.op.src, s.op.inc)
    if (accepted and out == "ok")
      s' = if (s.op.kind == "nswitch") { ...st, op: { ...st.op, phase: "releasing", why: "undone" } }
           else finish(st, false, false, "undo-done")
    else if (accepted and out == "lost") s' = finish(st, false, true, "")   // AccountSwitchRecoveryFailed
    else s' = finish(s, false, true, "")
  }

  // ------------------------------------------------------------------ native switch fence

  // _save_native_fence: the evidence is durable before the acquisition.
  action saveFence(ok: bool): bool = all {
    opIs("nswitch", "begun"),
    val r = s.op.req
    val t = T(s.op.name)
    if (ok and not(s.fences.get(r).present))
      s' = { ...s, clock: s.clock + 1,
             fences: s.fences.set(r, { present: true, name: s.op.name, rcpt: t.rcpt, fence: s.clock }),
             op: { ...s.op, fence: s.clock, phase: "saved" } }
    else s' = finish(s, false, false, "")
  }

  // switch_input_acquire. lostSet / lostUnset: no reply, the fence set or not (recovery required).
  action acquireFence(out: str): bool = all {
    opIs("nswitch", "saved"),
    val n = s.op.name
    val r = s.op.req
    val t = T(n)
    val ok = s.hostUp and t.live and t.inc == s.op.inc and t.fence == 0
    val forget = { ...s, fences: s.fences.set(r, NO_FENCE) }
    val fencedSt = setTerm(s, n, { ...t, fence: s.op.fence })
    if (not(s.hostUp)) s' = finish(forget, false, false, "")      // HostNotReached
    else if (ok and out == "ok") s' = { ...fencedSt, op: { ...s.op, phase: "fenced" } }
    else if (ok and out == "lostSet") s' = finish(fencedSt, false, true, "")
    else if (out == "lostUnset") s' = finish(s, false, true, "")
    else s' = finish(forget, false, false, "")                    // refused: nothing was stopped
  }

  // Checks between the acquisition and the stop failed (settings, profile validation, OpenCode
  // lineage): nothing was signalled, the fence is released.
  action abortBeforeStop = all {
    opIs("nswitch", "fenced"),
    s' = { ...s, op: { ...s.op, phase: "releasing", why: "clean" } }
  }

  // _release_native_fence. lost: no reply, released or not.
  action releaseFence(out: str, applied: bool): bool = all {
    opIs("nswitch", "releasing"),
    val n = s.op.name
    val t = T(n)
    val ok = s.hostUp and t.live and t.fence == s.op.fence
    val early = s.op.why == "clean" and s.op.signalled
    val rel = { ...setTerm(s, n, { ...t, fence: 0 }), earlyRelease: s.earlyRelease or early }
    if (ok and out == "ok") s' = { ...rel, op: { ...s.op, phase: "forgetting" } }
    else if (ok and out == "lost" and applied) s' = finish(rel, false, true, "")
    else s' = finish(s, false, true, "")   // NativeFenceRecoveryRequired
  }

  // _forget_native_fence, then the request's outcome.
  action forgetFence = all {
    opIs("nswitch", "forgetting"),
    val st = { ...s, fences: s.fences.set(s.op.req, NO_FENCE) }
    s' = if (s.op.why == "target") finish(st, true, false, "nswitch-done")
         else if (s.op.why == "undone") finish(st, false, false, "undo-done")
         else finish(st, false, false, "")
  }

  // api_session_action_recover_fence: the owner releases an orphaned fence after inspecting the
  // session (assumed: the conversation is no longer flagged). Refused while the switch executes
  // or when the original terminal (creation receipt) is gone.
  action recoverFence(r: int): bool = all {
    s.webUp, s.hostUp, not(s.op.req == r and s.op.kind != "idle"),
    val f = s.fences.get(r)
    val t = T(f.name)
    all {
      f.present, t.live, t.rcpt == f.rcpt, t.fence == f.fence, not(s.inspect.contains(t.conv)),
      s' = withEvent({ ...setTerm(s, f.name, { ...t, fence: 0 }), fences: s.fences.set(r, NO_FENCE) },
                     "fence-recovered")
    }
  }

  // ------------------------------------------------------------------ session-action requests

  // An agent asks for a restart or an account switch of its own session.
  action agentRequest(r: int, n: str, kind: str, dst: str): bool = all {
    s.webUp, s.reqs.get(r).state == "none",
    T(n).live, T(n).conv != "", fgAt(n),
    kind == "restart" or (kind.in(Set("lswitch", "nswitch")) and dst != T(n).acct),
    s' = { ...s, reqs: s.reqs.set(r, { state: "pending", kind: kind, name: n, conv: T(n).conv,
                                       dst: dst, tab: "", execs: 0 }) }
  }

  // claim: a pending request is leased to one browser tab.
  action ownerClaim(r: int, tab: str): bool = all {
    s.webUp, s.reqs.get(r).state == "pending",
    s' = { ...s, reqs: s.reqs.set(r, { ...s.reqs.get(r), state: "claimed", tab: tab }) }
  }

  // decide: only the tab holding the lease decides.
  action ownerDecide(r: int, tab: str, approve: bool): bool = all {
    s.webUp, s.reqs.get(r).state == "claimed", s.reqs.get(r).tab == tab,
    s' = { ...s, reqs: s.reqs.set(r, { ...s.reqs.get(r), state: if (approve) "approved" else "rejected" }) }
  }

  // begin_execution (approved -> executing, in one transaction), then the action starts.
  action beginExecution(r: int): bool = all {
    s.webUp, s.op.kind == "idle", s.reqs.get(r).state == "approved",
    val q = s.reqs.get(r)
    val t = T(q.name)
    val reqs2 = s.reqs.set(r, { ...q, state: "executing", execs: q.execs + 1 })
    val op = { ...IDLE, kind: q.kind, phase: if (q.kind == "nswitch") "begun" else "ready",
               name: q.name, conv: q.conv, src: t.acct, dst: if (q.kind == "restart") t.acct else q.dst,
               inc: t.inc, req: r }
    val usable = t.live and t.conv == q.conv and fgAt(q.name) and not(s.inspect.contains(q.conv))
                 and (q.kind == "restart" or q.dst != t.acct)
    s' = if (usable) { ...s, reqs: reqs2, op: op } else finish({ ...s, reqs: reqs2, op: op }, false, false, "")
  }

  // ------------------------------------------------------------------ replacement by a standby

  action replaceBegin(n: str): bool = all {
    s.webUp, s.op.kind == "idle", s.hostUp,
    val t = T(n)
    all {
      t.live, t.conv != "", fgAt(n), not(s.inspect.contains(t.conv)),
      s' = { ...s, op: { ...IDLE, kind: "replace", phase: "ready", name: n, conv: t.conv, src: t.acct,
                         dst: t.acct, inc: t.inc } }
    }
  }

  // new_session of the standby (a shell with the nonce, no conversation claimed), confirmed by
  // its nonce (_confirm_standby).
  action standbyNew(m: str, out: str): bool = all {
    opIs("replace", "ready"),
    if (s.hostUp and freeName(m) and out == "ok")
      s' = { ...created(s, m, "", s.op.src), op: { ...s.op, to: m, nonce: s.clock, phase: "standby" } }
    else if (s.hostUp and freeName(m) and out == "lost") s' = finish(created(s, m, "", s.op.src), false, false, "")
    else s' = finish(s, false, false, "")
  }

  // kill_if of the exact source incarnation, then _wait_source_gone; the standby takes the
  // source's arrangement and is the session that resumes the conversation.
  action killSource(out: str): bool = all {
    opIs("replace", "standby"),
    val n = s.op.name
    val m = s.op.to
    val t = T(n)
    val ok = s.hostUp and t.live and t.inc == s.op.inc
    val killed = { ...setTerm(s, n, { ...t, live: false, fence: 0 }), procs: dropAt(s.procs, n) }
    val mine = T(m).live and T(m).nonce == s.op.nonce   // _confirm_standby, kill_if of its exact incarnation
    val retired = if (mine) setTerm(killed, m, { ...killed.term.get(m), live: false }) else killed
    val retiredOnly = if (mine) setTerm(s, m, { ...T(m), live: false }) else s
    if (not(mine)) s' = finish(s, false, false, "")   // "Prepared standby no longer belongs to this restart"
    else if (ok and out == "ok")
      s' = { ...setTerm(killed, m, { ...killed.term.get(m), conv: s.op.conv }), op: { ...s.op, phase: "killed" } }
    else if (ok and out == "lost") s' = finish(retired, false, true, "")   // "Source stop unconfirmed"
    else s' = finish(retiredOnly, false, false, "")                         // refused: standby retired
  }

  // _start_replacement: start_if in the standby once the source is gone.
  action startReplacement(out: str): bool = all {
    opIs("replace", "killed"),
    val m = s.op.to
    val t = T(m)
    val accepted = s.hostUp and t.live and t.fence == 0 and t.nonce == s.op.nonce
    val st = startedInPlace(s, m, s.op.conv, s.op.src, t.inc)
    if (accepted and out == "ok") s' = finish(st, true, false, "replace-done")
    else if (accepted and out == "lost") s' = finish(st, false, false, "")
    else s' = finish(s, false, false, "")   // "a standby session is available"
  }

  // ------------------------------------------------------------------ restore (page)

  // restore_one: no durable intent; the conversation must not be held, the offer not held in
  // memory. The session is created under any free name (unique_name).
  pure def pageCreateOk(st: St, n: str, m: str): bool =
    val o = st.offers.get(n)
    and {
      st.webUp, st.op.kind == "idle", st.hostUp,
      o.present, o.intent == 0, not(st.held.contains(n)),
      not(holderVisibleIn(st, o.conv)), not(st.recent.contains(o.conv)),
      not(tOf(st, m).live), m == n or not(st.offers.get(m).present),
      st.disk.contains((o.conv, o.acct)),
    }
  pure def pageCreateF(st: St, n: str, m: str, out: str): St =
    val o = st.offers.get(n)
    val st2 = { ...created(st, m, o.conv, o.acct), recent: st.recent.union(Set(o.conv)) }
    if (out == "ok") { ...st2, op: { ...IDLE, kind: "page", phase: "created", name: n, to: m, conv: o.conv } }
    else if (out == "lost")   // CreationUncertain: the offer and the conversation are held
      { ...st2, held: st.held.union(Set(n)) }
    else st   // refused before or by the host: nothing created, offer kept

  action pageCreate(n: str, m: str, out: str): bool = all {
    pageCreateOk(s, n, m),
    s' = pageCreateF(s, n, m, out)
  }

  // What follows a restore that created session m for the offer of n: the restored incarnation
  // descends from the offered one (ghost), and the board, the wakes and the label of the offered
  // incarnation go to it. mailByName: the mutant that carries every wake of the name, whatever
  // incarnation it names (for stepMailByName).
  pure def carried(st: St, n: str, m: str, mailByName: bool): St =
    val o = st.offers.get(n)
    val i = tOf(st, m).inc
    val b = st.boards.get(n)
    val boards2 = if (b.inc == o.inc) st.boards.set(n, NO_BOARD).set(m, { ...b, inc: i }) else st.boards
    { ...st,
      mail: st.mail.map(x => if (x.name == n and (x.inc == o.inc or mailByName)) { ...x, name: m, inc: i } else x),
      boards: boards2,
      labels: if (st.labels.contains(o.inc)) st.labels.union(Set(i)) else st.labels,
      restoredFrom: st.restoredFrom.union(Set((o.inc, i)))
        .union(st.restoredFrom.filter(r => r._2 == o.inc).map(r => (r._1, i))),
    }

  pure def pageCompleteF(st: St, ok: bool, mailByName: bool): St =
    val n = st.op.name
    val m = st.op.to
    val live = st.hostUp and tOf(st, m).live and tOf(st, m).conv == st.op.conv
    if (live and ok)
      finish({ ...carried(st, n, m, mailByName), offers: st.offers.set(n, NO_OFFER) }, true, false, "page-done")
    else finish({ ...st, held: st.held.union(Set(n)) }, false, false, "")   // the offer stays, held

  // _complete_restored: confirm the session, carry the mail and the board, settle the offer.
  action pageCompleteWith(ok: bool, mailByName: bool): bool = all {
    opIs("page", "created"),
    s' = pageCompleteF(s, ok, mailByName)
  }

  action pageComplete(ok: bool): bool = pageCompleteWith(ok, false)

  // ------------------------------------------------------------------ restore (exact)

  // restore_exact, unmarked offer: the checks, then the intent written durably (begin_restoring).
  // wrote: the write reached the file; synced: it completed. A failed write is withdrawn
  // (_withdraw_intent), which can itself fail (clearOk).
  pure def exactBeginOk(st: St, n: str): bool =
    val o = st.offers.get(n)
    and {
      st.webUp, st.op.kind == "idle",
      o.present, o.intent == 0, not(st.held.contains(n)),
      not(holderVisibleIn(st, o.conv)), not(st.recent.contains(o.conv)), not(tOf(st, n).live),
    }
  pure def exactBeginF(st: St, n: str, wrote: bool, synced: bool, clearOk: bool): St =
    val o = st.offers.get(n)
    val k = st.clock
    val st2 = { ...st, clock: st.clock + 1, exactNonces: st.exactNonces.union(Set(k)) }
    if (wrote and synced)
      { ...st2, offers: st.offers.set(n, { ...o, intent: k }),
                op: { ...IDLE, kind: "exact", phase: "intent", name: n, conv: o.conv, src: o.acct, nonce: k } }
    else if (wrote and not(clearOk))   // the intent stays; a retry answers restore-interrupted
      { ...st2, offers: st.offers.set(n, { ...o, intent: k }), staleOk: st.staleOk.union(Set(k)) }
    else st2                           // not-restored: nothing created

  action exactBegin(n: str, wrote: bool, synced: bool, clearOk: bool): bool = all {
    exactBeginOk(s, n),
    s' = exactBeginF(s, n, wrote, synced, clearOk)
  }

  // _create_exact: new_session with exact=True and the recorded nonce.
  //   ok: created; refused: a final refusal (name taken, launch refused) -> withdraw the intent;
  //   lost: the outcome is unknown (CreationUncertain), the intent stays.
  pure def exactCreateF(st: St, out: str, applied: bool, clearOk: bool): St =
    val n = st.op.name
    val k = st.op.nonce
    val o = st.offers.get(n)
    val free = st.hostUp and not(tOf(st, n).live) and not(holderVisibleIn(st, st.op.conv))
    val made = { ...created(st, n, st.op.conv, st.op.src), recent: st.recent.union(Set(st.op.conv)) }
    val madeK = setTerm(made, n, { ...made.term.get(n), nonce: k })
    if (free and out == "ok") { ...madeK, op: { ...st.op, phase: "created" } }
    else if (free and out == "lost")
      finish({ ...(if (applied) madeK else st), recent: st.recent.union(Set(st.op.conv)),
               staleOk: st.staleOk.union(Set(k)) }, false, false, "")
    else
      // a final refusal: no session can appear, the intent is withdrawn
      finish({ ...st, offers: if (clearOk) st.offers.set(n, { ...o, intent: 0 }) else st.offers,
               staleOk: if (clearOk) st.staleOk else st.staleOk.union(Set(k)) }, false, false,
             if (clearOk) "intent-withdrawn" else "")

  action exactCreate(out: str, applied: bool, clearOk: bool): bool = all {
    opIs("exact", "intent"),
    s' = exactCreateF(s, out, applied, clearOk)
  }

  // A retry of the same guarded restore of a marked offer: straight to the completion.
  action exactRetry(n: str): bool = all {
    s.webUp, s.op.kind == "idle",
    val o = s.offers.get(n)
    all {
      o.present, o.intent != 0,
      s' = { ...s, op: { ...IDLE, kind: "exact", phase: "created", name: n, conv: o.conv, src: o.acct, nonce: o.intent } }
    }
  }

  // _complete_exact: the session of the intent (by its nonce) is bound, then finished (board,
  // mail, drop_lost). ok = false: completion-failed, the offer and its intent stay for a retry.
  pure def exactCompleteF(st: St, ok: bool): St =
    val n = st.op.name
    val live = st.hostUp and tOf(st, n).live and tOf(st, n).nonce == st.op.nonce
    if (live and ok)
      finish({ ...carried(st, n, n, false), offers: st.offers.set(n, NO_OFFER) }, true, false, "exact-done")
    else finish(st, false, false, "")   // restore-interrupted, host-error or completion-failed

  action exactComplete(ok: bool): bool = all {
    opIs("exact", "created"),
    s' = exactCompleteF(s, ok)
  }

  // api_restore_discard: the owner drops an offer, and its board.
  pure def discardF(st: St, n: str): St =
    val o = st.offers.get(n)
    val c = o.conv
    val recordedC = NAMES.exists(x => tOf(st, x).live and tOf(st, x).conv == c)
    withEvent({ ...st, offers: st.offers.set(n, NO_OFFER), held: st.held.exclude(Set(n)),
                boards: if (st.boards.get(n).inc == o.inc) st.boards.set(n, NO_BOARD) else st.boards,
                ended: st.ended.union(Set(o.inc)),
                released: if (recordedC or runningIn(st, c)) st.released else st.released.union(Set(c)) },
              "discard")

  action discard(n: str): bool = all {
    s.webUp, not(restoreBusy), s.offers.get(n).present,
    s' = discardF(s, n)
  }

  // ------------------------------------------------------------------ steps

  pure val STOP_OUTS = Set("ok", "refused", "uncGone", "uncLinger", "uncKept", "late")

  // The `created` a kill names: the live incarnation, the offered one of that name, or an
  // earlier one (a page left open across a restart or a restore).
  pure val KILL_TARGETS = Set("current", "offered", "earlier")
  def killTarget(n: str, which: str): int =
    if (which == "current") T(n).inc
    else if (which == "offered") s.offers.get(n).inc
    else T(n).inc - 1

  // Everything but the stop, shared by the correct model and the defect.
  action stepOthers = any {
    hostCrash, hostRestart, webCrash, webRestart,
    nondet pid = s.procs.map(p => p.pid).union(Set(0)).oneOf()
    agentExit(pid),
    nondet n = NAMES.oneOf()
    enqueueMail(n),
    nondet m = s.mail.union(Set({ name: "n1", inc: 0, origin: 0 })).oneOf()
    deliverMail(m),
    nondet n = NAMES.oneOf()
    ownerTypeResume(n),
    nondet c = CONVS.oneOf()
    ownerInspect(c),
    nondet n = NAMES.oneOf()
    nondet c = CONVS.oneOf()
    nondet a = ACCTS.oneOf()
    any { newSession(n, c, a), historyResume(n, c, a) },
    nondet n = NAMES.oneOf()
    nondet i = KILL_TARGETS.oneOf()
    kill(n, killTarget(n, i)),
    nondet p = s.procs.union(Set(NO_PROC)).oneOf()
    nondet dead = Bool.oneOf()
    adoptStop(p, dead),
    nondet n = NAMES.oneOf()
    nondet out = Set("ok", "lost", "refused").oneOf()
    adoptStart(n, out),
    nondet n = NAMES.oneOf()
    nondet kind = Set("restart", "lswitch").oneOf()
    nondet a = ACCTS.oneOf()
    ownerRelaunch(n, kind, a),
    nondet out = Set("ok", "clean", "uncertain").oneOf()
    nondet copied = Bool.oneOf()
    carry(out, copied),
    nondet out = Set("ok", "lost", "refused", "ctx").oneOf()
    startTarget(out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    undoStart(out),
    nondet ok = Bool.oneOf()
    saveFence(ok),
    nondet out = Set("ok", "refused", "lostSet", "lostUnset").oneOf()
    acquireFence(out),
    abortBeforeStop,
    nondet out = Set("ok", "lost", "refused").oneOf()
    nondet applied = Bool.oneOf()
    releaseFence(out, applied),
    forgetFence,
    nondet r = REQS.oneOf()
    recoverFence(r),
    nondet r = REQS.oneOf()
    nondet n = NAMES.oneOf()
    nondet kind = Set("restart", "lswitch", "nswitch").oneOf()
    nondet a = ACCTS.oneOf()
    agentRequest(r, n, kind, a),
    nondet r = REQS.oneOf()
    nondet tab = TABS.oneOf()
    ownerClaim(r, tab),
    nondet r = REQS.oneOf()
    nondet tab = TABS.oneOf()
    nondet approve = Bool.oneOf()
    ownerDecide(r, tab, approve),
    nondet r = REQS.oneOf()
    beginExecution(r),
    nondet n = NAMES.oneOf()
    replaceBegin(n),
    nondet m = NAMES.oneOf()
    nondet out = Set("ok", "lost", "refused").oneOf()
    standbyNew(m, out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    killSource(out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    startReplacement(out),
    nondet n = NAMES.oneOf()
    nondet m = NAMES.oneOf()
    nondet out = Set("ok", "lost", "refused").oneOf()
    pageCreate(n, m, out),
    nondet ok = Bool.oneOf()
    pageComplete(ok),
    nondet n = NAMES.oneOf()
    nondet wrote = Bool.oneOf()
    nondet synced = Bool.oneOf()
    nondet clearOk = Bool.oneOf()
    exactBegin(n, wrote, synced, clearOk),
    nondet out = Set("ok", "lost", "refused").oneOf()
    nondet applied = Bool.oneOf()
    nondet clearOk = Bool.oneOf()
    exactCreate(out, applied, clearOk),
    nondet n = NAMES.oneOf()
    exactRetry(n),
    nondet ok = Bool.oneOf()
    exactComplete(ok),
    nondet n = NAMES.oneOf()
    discard(n),
    nondet n = NAMES.oneOf()
    writeBoard(n),
    nondet n = NAMES.oneOf()
    organize(n),
  }

  action step = any {
    stepOthers,
    nondet out = STOP_OUTS.oneOf()
    stopAgent(out),
  }

  // The deliberate defect: the native switch reads an uncertain stop as a refusal that preceded
  // every signal, so it releases the fence and reports that nothing was stopped.
  action stepDefect = any {
    stepOthers,
    nondet out = STOP_OUTS.oneOf()
    stopAgentDefect(out),
  }

  // The switch flows with every crash and the actors that can touch a switched session: a
  // restriction of `step` (each branch is a branch of `step`), used with initSwitch so that random
  // simulation and bounded checking reach the end of a switch.
  action switchOthers = any {
    hostCrash, hostRestart, webCrash, webRestart,
    nondet pid = s.procs.map(p => p.pid).union(Set(0)).oneOf()
    agentExit(pid),
    nondet n = NAMES.oneOf()
    enqueueMail(n),
    nondet m = s.mail.union(Set({ name: "n1", inc: 0, origin: 0 })).oneOf()
    deliverMail(m),
    nondet n = NAMES.oneOf()
    ownerTypeResume(n),
    nondet c = CONVS.oneOf()
    ownerInspect(c),
    nondet n = NAMES.oneOf()
    nondet i = KILL_TARGETS.oneOf()
    kill(n, killTarget(n, i)),
    nondet r = REQS.oneOf()
    beginExecution(r),
    nondet ok = Bool.oneOf()
    saveFence(ok),
    nondet out = Set("ok", "refused", "lostSet", "lostUnset").oneOf()
    acquireFence(out),
    abortBeforeStop,
    nondet out = Set("ok", "clean", "uncertain").oneOf()
    nondet copied = Bool.oneOf()
    carry(out, copied),
    nondet out = Set("ok", "lost", "refused", "ctx").oneOf()
    startTarget(out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    undoStart(out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    nondet applied = Bool.oneOf()
    releaseFence(out, applied),
    forgetFence,
    nondet r = REQS.oneOf()
    recoverFence(r),
  }

  action stepSwitch = any {
    switchOthers,
    nondet out = STOP_OUTS.oneOf()
    stopAgent(out),
  }

  action stepSwitchDefect = any {
    switchOthers,
    nondet out = STOP_OUTS.oneOf()
    stopAgentDefect(out),
  }

  // Two deliberate defects for the invariants added with the replay (each must be reported):
  // a kill by name alone (killExact), and a page restore that carries every wake of the name
  // (mailFollows).
  action stepKillByName = any {
    step,
    nondet n = NAMES.oneOf()
    nondet i = KILL_TARGETS.oneOf()
    killWith(n, killTarget(n, i), true),
  }

  action stepMailByName = any {
    step,
    nondet ok = Bool.oneOf()
    pageCompleteWith(ok, true),
  }

  // The registry holder across an in-place restart: the owner restart and the legacy switch in
  // place, a History resume of any conversation into any free name, the owner's input, agent exits
  // and crashes. A restriction of `step` (each branch is a branch of `step`), used from init (the
  // OCaml design) and from initPythonHolder (the Python reference semantics).
  action stepRestartResume = any {
    hostCrash, webCrash, webRestart,
    nondet pid = s.procs.map(p => p.pid).union(Set(0)).oneOf()
    agentExit(pid),
    nondet n = NAMES.oneOf()
    ownerTypeResume(n),
    nondet n = NAMES.oneOf()
    nondet c = CONVS.oneOf()
    nondet a = ACCTS.oneOf()
    historyResume(n, c, a),
    nondet n = NAMES.oneOf()
    nondet kind = Set("restart", "lswitch").oneOf()
    nondet a = ACCTS.oneOf()
    ownerRelaunch(n, kind, a),
    nondet out = STOP_OUTS.oneOf()
    stopAgent(out),
    nondet out = Set("ok", "clean", "uncertain").oneOf()
    nondet copied = Bool.oneOf()
    carry(out, copied),
    nondet out = Set("ok", "lost", "refused", "ctx").oneOf()
    startTarget(out),
    nondet out = Set("ok", "lost", "refused").oneOf()
    undoStart(out),
  }

  // ------------------------------------------------------------------ request-level replay
  //
  // The replay (ocaml/web/lifecycle/test/lifecycle_replay_itf.ml, tests/lifecycle-replay.test.ts)
  // drives the real servers one HTTP request at a time; it cannot stop a request between two of
  // the steps above, nor make the host lose a reply. So the replayed trace comes from
  // `initReplay` and `stepReplay`: each action is one request (or one environment event) and is
  // the composition of the pure functions of the actions above along the path the servers take
  // when every write and every reply succeeds. A request a check refuses leaves the state as it
  // is and names its outcome class. `view` is what the replay observes; the invariants are checked
  // on `stepReplay` as on `step`.
  //
  // Restricted to what the replay drives: one account (A), agent sessions only (the model offers
  // no plain shell), a page restore under the offer's own name (the model has no "-2" names), and
  // no History resume, adopt, switch or crash of the web server.

  pure def placeOf(st: St, n: str, i: int): str =
    if (tOf(st, n).live and tOf(st, n).inc == i) "live"
    else if (st.offers.get(n).present and st.offers.get(n).inc == i) "offer"
    else "other"

  pure def viewOf(st: St, outcome: List[str]): View = {
    live: NAMES.filter(n => tOf(st, n).live)
      .mapBy(n => { conv: tOf(st, n).conv, labelled: st.labels.contains(tOf(st, n).inc) }),
    offers: NAMES.filter(n => st.offers.get(n).present)
      .mapBy(n => { conv: st.offers.get(n).conv, marked: st.offers.get(n).intent != 0 }),
    boards: NAMES.filter(n => st.boards.get(n).inc != 0).mapBy(n => placeOf(st, n, st.boards.get(n).inc)),
    mail: st.mail.map(m => (m.name, placeOf(st, m.name, m.inc))),
    outcome: outcome,
  }

  pure def observedAll(st: St, outcome: List[str]): St =
    { ...st, view: viewOf(st, outcome), replayStep: st.replayStep + 1 }
  pure def observed(st: St, outcome: str): St = observedAll(st, [outcome])

  pure val INIT_REPLAY: St = {
    ...INIT,
    term: NAMES.mapBy(n => NO_TERM),
    procs: Set(),
    disk: Set(),
    owned: Set(),
  }

  action initReplay = all { s' = observed(INIT_REPLAY, "initial") }

  // POST /api/restore {names: [n]}: restore_one, under the restore and organisation locks.
  pure def pageRestoreF(st: St, n: str): St =
    val o = st.offers.get(n)
    if (not(o.present)) observed(st, "not_found")
    else if (o.intent != 0) observed(st, "in_progress")
    else if (holderVisibleIn(st, o.conv) or st.recent.contains(o.conv)) observed(st, "conversation_running")
    else if (not(pageCreateOk(st, n, n))) observed(st, "refused")
    else observed(pageCompleteF(pageCreateF(st, n, n, "ok"), true, false), "restored")

  // POST /api/restore {names: [n], expected: ...}: restore_exact. stale: the expected offer is an
  // earlier one (another `created`).
  pure def exactRestoreF(st: St, n: str, stale: bool): St =
    val o = st.offers.get(n)
    if (not(o.present)) observed(st, "not_found")
    else if (stale) observed(st, "expected_mismatch")
    else if (o.intent != 0) observed(st, "interrupted")
    else if (holderVisibleIn(st, o.conv) or st.recent.contains(o.conv)) observed(st, "conversation_running")
    else if (tOf(st, n).live) observed(st, "target_occupied")
    else if (not(exactBeginOk(st, n))) observed(st, "refused")
    else observed(exactCompleteF(exactCreateF(exactBeginF(st, n, true, true, true), "ok", true, true), true),
                  "restored")

  pure def killOutcome(st: St): str = if (st.lastKill.ended != 0) "killed" else "kill_refused"

  action rNew(n: str, c: str): bool = all {
    newSessionOk(s, n, c),
    s' = observed(newSessionF(s, n, c, "A"), "created")
  }

  action rKill(n: str, which: str): bool = all {
    s.webUp, s.hostUp, T(n).live,
    val st = killF(s, n, killTarget(n, which), false)
    s' = observed(st, killOutcome(st))
  }

  // The PTY host dies and starts again; the next listing records the offers.
  action rRestartHost = all {
    s.hostUp,
    s' = observed({ ...hostCrashF(s), hostUp: true }, "restarted")
  }

  action rMail(n: str): bool = all {
    T(n).live, s.mail.size() < MAX_MAIL, not(s.mail.exists(m => m.name == n)),
    s' = observed(enqueueMailF(s, n), "mail")
  }

  action rBoard(n: str): bool = all {
    s.webUp, T(n).live, s.boards.get(n).inc == 0,
    s' = observed(writeBoardF(s, n), "board")
  }

  action rOrganize(n: str): bool = all {
    s.webUp, s.hostUp, T(n).live, not(s.labels.contains(T(n).inc)),
    s' = observed(organizeF(s, n), "organized")
  }

  action rPage(n: str): bool = all {
    s.webUp, s.hostUp, s.op.kind == "idle",
    s' = pageRestoreF(s, n)
  }

  action rExact(n: str, stale: bool): bool = all {
    s.webUp, s.hostUp, s.op.kind == "idle", s.offers.get(n).present,
    s' = exactRestoreF(s, n, stale)
  }

  action rDiscard(n: str): bool = all {
    s.webUp, s.op.kind == "idle", s.offers.get(n).present,
    s' = observed(discardF(s, n), "discarded")
  }

  // Two page restores of one offer at once: the restore lock runs them one after the other.
  action rRestoreTwice(n: str): bool = all {
    s.webUp, s.hostUp, s.op.kind == "idle", s.offers.get(n).present,
    val first = pageRestoreF(s, n)
    val second = pageRestoreF(first, n)
    s' = { ...second, view: { ...second.view, outcome: first.view.outcome.concat(second.view.outcome) },
           replayStep: s.replayStep + 1 }
  }

  // A page restore of n and, at the same time, a kill naming the offered incarnation of n (a page
  // that still shows the lost session): kill_if never matches the restored session, whichever runs
  // first.
  action rRestoreKill(n: str): bool = all {
    s.webUp, s.hostUp, s.op.kind == "idle", s.offers.get(n).present,
    val restored = pageRestoreF(s, n)
    val killed = killF(restored, n, s.offers.get(n).inc, false)
    s' = { ...observedAll(killed, restored.view.outcome.append(killOutcome(killed))), replayStep: s.replayStep + 1 }
  }

  // A page restore of n and, at the same time, a label on another live session m: the restore
  // holds the organisation lock, so the label is written before or after it, and both stay.
  action rRestoreOrganize(n: str, m: str): bool = all {
    s.webUp, s.hostUp, s.op.kind == "idle", s.offers.get(n).present, m != n, T(m).live,
    not(s.labels.contains(T(m).inc)),
    val restored = pageRestoreF(s, n)
    s' = { ...observedAll(organizeF(restored, m), restored.view.outcome.append("organized")),
           replayStep: s.replayStep + 1 }
  }

  action stepReplay = any {
    nondet n = NAMES.oneOf()
    nondet c = ALL_CONVS.oneOf()
    rNew(n, c),
    nondet n = NAMES.oneOf()
    nondet which = Set("current", "earlier").oneOf()
    rKill(n, which),
    rRestartHost,
    nondet n = NAMES.oneOf()
    rMail(n),
    nondet n = NAMES.oneOf()
    rBoard(n),
    nondet n = NAMES.oneOf()
    rOrganize(n),
    nondet n = NAMES.oneOf()
    rPage(n),
    nondet n = NAMES.oneOf()
    nondet stale = Bool.oneOf()
    rExact(n, stale),
    nondet n = NAMES.oneOf()
    rDiscard(n),
    nondet n = NAMES.oneOf()
    rRestoreTwice(n),
    nondet n = NAMES.oneOf()
    rRestoreKill(n),
    nondet n = NAMES.oneOf()
    nondet m = NAMES.oneOf()
    rRestoreOrganize(n, m),
  }

  // The replayed scenario: one fixed path through stepReplay (each branch is a branch of it),
  // checked in as specs/lifecycle/traces/replay-scenario.itf.json. It reaches, in order: a
  // restore racing a label on another session, with the board, the wake and the label carried; a
  // kill naming the old incarnation; a stale and a good guarded restore; the conversation guard; a
  // discard; a kill that is never offered again; two restores of one offer at once; a restore
  // racing a kill of the old incarnation.
  action stepScenario = any {
    all { s.replayStep == 1, nondet n = Set("n1").oneOf() nondet c = Set("c1").oneOf() rNew(n, c) },
    all { s.replayStep == 2, nondet n = Set("n1").oneOf() rOrganize(n) },
    all { s.replayStep == 3, nondet n = Set("n1").oneOf() rBoard(n) },
    all { s.replayStep == 4, nondet n = Set("n1").oneOf() rMail(n) },
    all { s.replayStep == 5, rRestartHost },
    all { s.replayStep == 6, nondet n = Set("n2").oneOf() nondet c = Set("c2").oneOf() rNew(n, c) },
    all { s.replayStep == 7, nondet n = Set("n1").oneOf() nondet m = Set("n2").oneOf() rRestoreOrganize(n, m) },
    all { s.replayStep == 8, nondet n = Set("n1").oneOf() nondet which = Set("earlier").oneOf() rKill(n, which) },
    all { s.replayStep == 9, rRestartHost },
    all { s.replayStep == 10, nondet n = Set("n2").oneOf() nondet stale = Set(true).oneOf() rExact(n, stale) },
    all { s.replayStep == 11, nondet n = Set("n2").oneOf() nondet stale = Set(false).oneOf() rExact(n, stale) },
    all { s.replayStep == 12, nondet n = Set("n1").oneOf() rPage(n) },
    all { s.replayStep == 13, nondet n = Set("n1").oneOf() rDiscard(n) },
    all { s.replayStep == 14, nondet n = Set("n1").oneOf() nondet c = Set("c3").oneOf() rNew(n, c) },
    all { s.replayStep == 15, nondet n = Set("n2").oneOf() nondet which = Set("current").oneOf() rKill(n, which) },
    all { s.replayStep == 16, rRestartHost },
    all { s.replayStep == 17, nondet n = Set("n1").oneOf() rRestoreTwice(n) },
    all { s.replayStep == 18, nondet n = Set("n2").oneOf() nondet c = Set("c4").oneOf() rNew(n, c) },
    all { s.replayStep == 19, rRestartHost },
    all { s.replayStep == 20, nondet n = Set("n2").oneOf() rRestoreKill(n) },
    all { s.replayStep == 21, nondet n = Set("n1").oneOf() nondet stale = Set(false).oneOf() rExact(n, stale) },
  }

  // ------------------------------------------------------------------ invariants

  // I1. A conversation is never run by two processes at once (across accounts: a carried copy is
  // the same conversation).
  val noDoubleRun = ALL_CONVS.forall(c => s.procs.filter(p => p.conv == c).size() <= 1)

  // I2. The fence is held from its acquisition until an outcome is known: while the switch is
  // between the acquisition and the release, and as long as an agent an uncertain stop left
  // running sits behind a terminal the owner was not told to inspect.
  val fenceHeldWhileSwitching =
    (s.op.kind == "nswitch" and s.op.phase.in(Set("fenced", "stopped", "carried", "undoing"))
       and T(s.op.name).live) implies T(s.op.name).fence == s.op.fence
  val noEarlyRelease = not(s.earlyRelease)
  val lingeringGuarded = s.procs.forall(p =>
    (p.at != EXT and not(p.fg) and T(p.at).live) implies (T(p.at).fence != 0 or s.inspect.contains(p.conv)))
  val fenceSafety = fenceHeldWhileSwitching and noEarlyRelease and lingeringGuarded

  // I3. A guarded restore's intent is durable before the creation it authorises (a session
  // created for a guarded restore carries the nonce recorded in its offer), and it is withdrawn
  // after a final refusal: an intent outlives its session only when the outcome is unknown, the
  // withdrawal write failed, or the session ended.
  val intentBeforeCreate = NAMES.forall(n =>
    (T(n).live and s.exactNonces.contains(T(n).nonce) and s.offers.get(n).present)
      implies s.offers.get(n).intent == T(n).nonce)
  def intentAccounted(n: str, k: int): bool =
    s.staleOk.contains(k) or (T(n).live and T(n).nonce == k) or (s.op.kind == "exact" and s.op.nonce == k)
  val intentWithdrawn = NAMES.forall(n =>
    (s.offers.get(n).present and s.offers.get(n).intent != 0) implies intentAccounted(n, s.offers.get(n).intent))
  val intentSafety = intentBeforeCreate and intentWithdrawn

  // I4. No data loss. Every session, offer and process names an account that holds the
  // transcript; the source transcript stays while a switch is in flight (the carry copies, it
  // never removes the source); and a conversation a mesh session ran is always held by a live
  // session (so an offer is dropped only once a session runs its conversation), a process, an offer, the operation in flight, or a notice to the owner, unless
  // the owner let it go.
  val transcriptsPresent = and {
    NAMES.forall(n => (T(n).live and T(n).conv != "") implies s.disk.contains((T(n).conv, T(n).acct))),
    NAMES.forall(n => s.offers.get(n).present implies s.disk.contains((s.offers.get(n).conv, s.offers.get(n).acct))),
    s.procs.forall(p => s.disk.contains((p.conv, p.acct))),
    s.op.kind.in(Set("lswitch", "nswitch")) implies s.disk.contains((s.op.conv, s.op.src)),
  }
  val noOrphan = s.owned.forall(c =>
    s.released.contains(c) or recorded(c) or running(c) or offered(c) or s.inspect.contains(c)
      or (s.op.kind != "idle" and s.op.conv == c))
  val noDataLoss = transcriptsPresent and noOrphan

  // I5. An approved session action begins execution at most once, and only after the decision.
  val atMostOnce = REQS.forall(r => s.reqs.get(r).execs <= 1
    and (s.reqs.get(r).execs == 1 implies s.reqs.get(r).state.in(Set("executing", "completed", "failed"))))

  // I6. A wake addressed to an incarnation never reaches a process of another one.
  val noStaleDelivery = not(s.staleDelivered)

  // I7. A conversation is claimed in the identity registry by at most one live session: a
  // registry entry bound to the incarnation the PTY host lists (claim_identity, "held").
  val noDoubleClaim = ALL_CONVS.forall(c =>
    NAMES.filter(n => T(n).live and T(n).conv == c and T(n).reg == T(n).inc).size() <= 1)

  // I8. A board and a wake go only to the incarnation they were written for, or to a session
  // restored from it: never to another session, nor to a later incarnation of the same name that
  // does not descend from it.
  def descends(origin: int, i: int): bool = i == origin or s.restoredFrom.contains((origin, i))
  val boardsFollow = NAMES.forall(n => s.boards.get(n).inc != 0 implies descends(s.boards.get(n).origin, s.boards.get(n).inc))
  val mailFollows = s.mail.forall(m => descends(m.origin, m.inc))
  val carriedSafety = boardsFollow and mailFollows

  // I9. A kill ends at most the incarnation it names (kill_if): a kill of an old incarnation never
  // ends the new one.
  val killExact = s.lastKill.ended == 0 or s.lastKill.ended == s.lastKill.target

  // I10. An incarnation killed through the mesh, or an offer discarded, is never offered again.
  val noReappear = NAMES.forall(n => s.offers.get(n).present implies not(s.ended.contains(s.offers.get(n).inc)))

  // I11. An offer is restored at most once: no two sessions restored from one offered incarnation
  // live at the same time.
  val restoredOnce = NAMES.forall(a => NAMES.forall(b =>
    (a != b and T(a).live and T(b).live) implies
      not(s.restoredFrom.exists(r => r._2 == T(a).inc and s.restoredFrom.contains((r._1, T(b).inc))))))

  val safety = and {
    noDoubleRun, fenceSafety, intentSafety, noDataLoss, atMostOnce, noStaleDelivery,
    noDoubleClaim, carriedSafety, killExact, noReappear, restoredOnce,
  }

  // ------------------------------------------------------------------ reachability witnesses
  // Each must be violated by `quint run --invariant=<witness>`: the flow it names is reachable.

  val wNswitchDone = not(s.events.contains("nswitch-done"))
  val wUndoDone = not(s.events.contains("undo-done"))
  val wLswitchDone = not(s.events.contains("lswitch-done"))
  val wRestartDone = not(s.events.contains("restart-done"))
  val wReplaceDone = not(s.events.contains("replace-done"))
  val wExactDone = not(s.events.contains("exact-done"))
  val wPageDone = not(s.events.contains("page-done"))
  val wAdoptDone = not(s.events.contains("adopt-done"))
  val wFenceRecovered = not(s.events.contains("fence-recovered"))
  val wIntentWithdrawn = not(s.events.contains("intent-withdrawn"))
  val wStaleMailRefused = not(s.events.contains("stale-mail-refused"))
  val wLingering = not(s.procs.exists(p => not(p.fg)))
  val wKillRefused = not(s.events.contains("kill-refused"))
  val wBoardCarried = not(NAMES.exists(n => s.boards.get(n).inc != 0 and s.boards.get(n).inc != s.boards.get(n).origin))
  val wMailCarried = not(s.mail.exists(m => m.inc != m.origin))
  val wDiscard = not(s.events.contains("discard"))
}
