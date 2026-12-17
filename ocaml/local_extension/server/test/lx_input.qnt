// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The rights [input] and [resize] of the local session extension and the
// writers that serve input.send (docs/local-extension.md, "Permissions"): a
// bounded model of what ocaml/local_extension/lx_grants.ml and the writers
// of ocaml/local_extension/server/lx_server.ml decide.
//
// Two paired clients, one connection each, one session with two
// incarnations (a relaunch replaces the first, and the listing that follows
// retires it). A grant gives a client rights on one incarnation; [input] and
// [resize] each carry a stamp, fresh each time the right is given anew.
// An input.send is checked when it arrives ([Lx_grants.authorize]): refused,
// or a ticket bound to the stamp of [input], queued on the writer of
// (connection, incarnation). The writer takes its requests one at a time:
// the request is then in hand; its frame is begun on the PTY host only if
// the check made right before it passes (the [check] callback: the ticket
// still admitted, the client paired, the writer open, no stop); the host
// answers it later.
//
// An owner action is acknowledged when its function returns: by then the
// queued requests it withdrew are answered (revoked, not_found,
// shutting_down) and a writer whose client holds neither [input] nor
// [resize] is closed. A request in hand is answered immediately, even
// while its host attachment is pending. A frame already begun gets the
// host answer. Unpaired clients send no new requests.
//
// One step relation, [step]: every action is one the replay
// (lx_input_itf.ml) can force on the OCaml server, the writers taking their
// next request at once after each (a request is taken when its writer is
// idle). The invariants are checked on it by simulation.
//
// BUG selects a deliberately broken variant, for the checker to show that
// the invariants catch it:
// - "none": the server as it is;
// - "check_at_request_only": no check before the frame is begun, only the
//   one made when the request arrived;
// - "stamp_ignored": a ticket is still admitted while its client holds
//   [input], whatever grant it was authorized under, so a grant given anew
//   revives a request authorized under an earlier one;
// - "lazy_revoke": a change of the grants leaves the queued requests and
//   the writers as they are, for the check before the frame alone;
// - "carried_to_new_incarnation": a relaunch carries the grants of the old
//   incarnation to the new one, as a grant matched by name would;
// - "output_implies_input": [output] lets a client send input.
module lx_input {
  const BUG: str

  pure val CLIENTS = Set("a", "b")
  pure val INCARNATIONS = Set(1, 2)
  pure val MAX_REQS = 6
  pure val RIGHT_SETS = Set(
    Set(), Set("list"), Set("list", "output"), Set("list", "input"), Set("list", "resize"),
    Set("list", "input", "resize"), Set("list", "output", "input"),
  )

  type Grant = { rights: Set[str], inStamp: int, rzStamp: int }

  // the writer of (client, incarnation): its generation, and whether it is
  // open; a request names the generation that queued it
  type Writer = { gen: int, open: bool }

  type Req = {
    client: str,
    inc: int,
    // a ticket was given: the request was not refused when it arrived
    ticketed: bool,
    stamp: int,
    gen: int,
    // queued, inHand, begun, done
    status: str,
    answer: str,
    answers: int,
    // the answer as the client reads it ("": none yet); every answer reaches
    // it: a connection closes only once its requests are answered
    seen: str,
    // ghost: the rights it was authorized under, and whether the owner had
    // given that client input on that incarnation then
    authRights: Set[str],
    ownerGave: bool,
    // ghost: a change that withdrew its ticket (or a stop) was acknowledged
    // while it was not answered
    ackRevoked: bool,
    // ghost: its frame was begun while its ticket no longer held, or after
    // such an acknowledgement
    beganUnadmitted: bool,
    beganAfterAck: bool,
  }

  type St = {
    paired: Set[str],
    liveInc: int,
    maxInc: int,
    grants: (str, int) -> Grant,
    nextStamp: int,
    writers: (str, int) -> Writer,
    nextGen: int,
    reqs: int -> Req,
    nextReq: int,
    // ghost: the (client, incarnation) pairs the owner gave [input] to
    ownerGranted: Set[(str, int)],
    stopping: bool,
    turns: int,
    // the requests whose frame was begun, in order, and those whose bytes
    // the host accepted
    begun: List[int],
    typed: Set[int],
  }

  type Act = { name: str, client: str, inc: int, rights: Set[str], req: int, ok: bool }

  type Obs = { result: str, answers: int -> str, begun: List[int], typed: Set[int] }

  var st: St
  var act: Act
  var obs: Obs

  // ------------------------------------------------------------ the policy

  pure def grantOf(s: St, c: str, i: int): Grant = s.grants.get((c, i))

  pure def holds(s: St, c: str, i: int, r: str): bool = grantOf(s, c, i).rights.contains(r)

  // Lx_grants.still_admitted, as it should be: the grant still holds
  // [input], under the stamp the ticket was given
  pure def trulyAdmitted(s: St, x: Req): bool =
    holds(s, x.client, x.inc, "input") and grantOf(s, x.client, x.inc).inStamp == x.stamp

  pure def stillAdmitted(s: St, x: Req): bool =
    if (BUG == "stamp_ignored") holds(s, x.client, x.inc, "input")
    else if (BUG == "output_implies_input")
      trulyAdmitted(s, x) or (holds(s, x.client, x.inc, "output") and not(holds(s, x.client, x.inc, "input")))
    else trulyAdmitted(s, x)

  // what Lx_grants.authorize lets send input
  pure def mayInput(rights: Set[str]): bool =
    rights.contains("input") or (BUG == "output_implies_input" and rights.contains("output"))

  // ------------------------------------------------------------ the writers

  pure def writerOpen(s: St, x: Req): bool =
    val w = s.writers.get((x.client, x.inc))
    w.gen == x.gen and w.open

  // the check right before the frame (and when the writer takes a request)
  pure def allowed(s: St, x: Req): bool = and {
    writerOpen(s, x), not(s.stopping), s.paired.contains(x.client), stillAdmitted(s, x),
  }

  pure def notBegun(s: St): str = if (s.stopping) "shutting_down" else "revoked"

  pure def answerReq(s: St, k: int, a: str): St =
    val x = s.reqs.get(k)
    { ...s, reqs: s.reqs.set(k, { ...x, status: "done", answer: a, answers: x.answers + 1,
                                  seen: if (x.seen == "") a else x.seen }) }

  pure def setStatus(s: St, k: int, status: str): St =
    { ...s, reqs: s.reqs.set(k, { ...s.reqs.get(k), status: status }) }

  // The listener serializes each client and incarnation across generations.
  pure def busy(s: St, c: str, i: int): bool =
    s.reqs.keys().exists(k => {
      val x = s.reqs.get(k)
      x.client == c and x.inc == i and (x.status == "inHand" or x.status == "begun")
    })

  // the first queued request of the generation (-1: none)
  pure def headQueued(s: St, c: str, i: int, g: int): int =
    s.reqs.keys().fold(-1, (acc, k) => {
      val x = s.reqs.get(k)
      if (x.client == c and x.inc == i and x.gen == g and x.status == "queued" and (acc == -1 or k < acc)) k
      else acc
    })

  // every idle open writer takes its first queued request: in hand if its
  // check passes, answered otherwise
  pure def takeOne(s: St): St =
    tuples(CLIENTS, INCARNATIONS).fold(s, (acc, key) => {
      val w = acc.writers.get(key)
      if (not(w.open) or busy(acc, key._1, key._2)) acc
      else {
        val k = headQueued(acc, key._1, key._2, w.gen)
        if (k == -1) acc
        else if (allowed(acc, acc.reqs.get(k))) setStatus(acc, k, "inHand")
        else answerReq(acc, k, notBegun(acc))
      }
    })

  pure def takeAll(s: St): St = range(0, MAX_REQS).foldl(s, (acc, _i) => takeOne(acc))

  // A host callback can still be outstanding after the caller was answered.
  pure def withdraw(s: St, k: int, a: str): St =
    val x = s.reqs.get(k)
    if (x.status == "queued") answerReq(s, k, a)
    else if (x.status == "inHand" and x.seen == "")
      { ...s, reqs: s.reqs.set(k, { ...x, seen: a }) }
    else s

  // the writer closes: answer all requests that have not begun
  pure def closeWriter(s: St, key: (str, int), a: str): St =
    val w = s.writers.get(key)
    val s1 = { ...s, writers: s.writers.set(key, { ...w, open: false }) }
    s1.reqs.keys().fold(s1, (acc, k) => {
      val x = acc.reqs.get(k)
      if (x.client == key._1 and x.inc == key._2 and x.gen == w.gen)
        withdraw(acc, k, if (a == "not_found" and x.status == "inHand") "revoked" else a)
      else acc
    })

  // after any change of the grants, before its acknowledgement: uncommitted
  // requests whose ticket no longer holds are answered with revoked, and a
  // writer whose client holds neither input nor resize is closed
  pure def enforce(s: St): St =
    if (BUG == "lazy_revoke") s
    else {
      val s1 = s.reqs.keys().fold(s, (acc, k) => {
        val x = acc.reqs.get(k)
        if (x.ticketed and not(stillAdmitted(acc, x))) withdraw(acc, k, "revoked") else acc
      })
      tuples(CLIENTS, INCARNATIONS).fold(s1, (acc, key) => {
        val g = acc.grants.get(key)
        val keeps = g.rights.contains("list") and (g.rights.contains("input") or g.rights.contains("resize"))
        if (acc.writers.get(key).open and not(keeps)) closeWriter(acc, key, "revoked") else acc
      })
    }

  // ghost: the acknowledgement of an owner action, for every request still
  // unanswered whose ticket it withdrew (every one, for a stop)
  pure def acknowledge(s: St): St =
    { ...s, reqs: s.reqs.keys().mapBy(k => {
      val x = s.reqs.get(k)
      if (x.ticketed and x.status != "done" and (s.stopping or not(trulyAdmitted(s, x)))) { ...x, ackRevoked: true }
      else x
    }) }

  // ---------------------------------------------------- the environment

  pure val noGrant: Grant = { rights: Set(), inStamp: 0, rzStamp: 0 }

  // set_grant: [] revokes (any incarnation); other rights only on the live
  // incarnation; a right kept keeps its stamp, a right given anew gets a
  // fresh one
  pure def setGrant(s: St, c: str, i: int, rights: Set[str]): (St, str) =
    if (not(s.paired.contains(c))) (s, "not_found")
    else if (rights != Set() and i != s.liveInc) (s, "not_found")
    else {
      val old = grantOf(s, c, i)
      val freshIn = rights.contains("input") and not(old.rights.contains("input"))
      val freshRz = rights.contains("resize") and not(old.rights.contains("resize"))
      val inStamp = if (not(rights.contains("input"))) 0 else if (freshIn) s.nextStamp else old.inStamp
      val rzStamp =
        if (not(rights.contains("resize"))) 0
        else if (freshRz) s.nextStamp + (if (freshIn) 1 else 0)
        else old.rzStamp
      val s1 = {
        ...s,
        grants: s.grants.set((c, i), { rights: rights, inStamp: inStamp, rzStamp: rzStamp }),
        nextStamp: s.nextStamp + (if (freshIn) 1 else 0) + (if (freshRz) 1 else 0),
        ownerGranted: if (rights.contains("input")) s.ownerGranted.union(Set((c, i))) else s.ownerGranted,
      }
      (acknowledge(enforce(s1)), "ok")
    }

  // input.send: refused, or queued on the writer of (client, incarnation),
  // which is opened if none is
  pure def send(s: St, c: str, i: int): St =
    val k = s.nextReq
    val g = grantOf(s, c, i)
    val refusal =
      if (i != s.liveInc or not(g.rights.contains("list"))) "not_found"
      else if (not(mayInput(g.rights))) "forbidden"
      else ""
    val x0 = {
      client: c, inc: i, ticketed: refusal == "", stamp: g.inStamp, gen: 0,
      status: "done", answer: refusal, answers: 1, seen: refusal, authRights: g.rights,
      ownerGave: s.ownerGranted.contains((c, i)),
      ackRevoked: false, beganUnadmitted: false, beganAfterAck: false,
    }
    if (refusal != "") { ...s, reqs: s.reqs.put(k, x0), nextReq: k + 1 }
    else {
      val w = s.writers.get((c, i))
      val gen = if (w.open) w.gen else s.nextGen
      val s1 = {
        ...s,
        writers: s.writers.set((c, i), { gen: gen, open: true }),
        nextGen: if (w.open) s.nextGen else s.nextGen + 1,
        reqs: s.reqs.put(k, { ...x0, gen: gen, status: "queued", answer: "", answers: 0, seen: "" }),
        nextReq: k + 1,
      }
      takeAll(s1)
    }

  // unpairing: the client's grants go, its writers close (the queued
  // requests answered revoked); its connection stays open until what it had
  // in hand or begun is answered too
  pure def unpairOne(s: St, c: str): St =
    val s1 = { ...s, paired: s.paired.exclude(Set(c)),
               grants: s.grants.keys().mapBy(k => if (k._1 == c) noGrant else s.grants.get(k)) }
    tuples(Set(c), INCARNATIONS).fold(s1, (acc, key) =>
      if (acc.writers.get(key).open) closeWriter(acc, key, "revoked") else acc)

  // the client whose sessions.list retires the old incarnation ("": none
  // paired, nothing to retire)
  pure def lister(s: St): str =
    if (s.paired.contains("a")) "a" else if (s.paired.contains("b")) "b" else ""

  // a relaunch, then a sessions.list: the grants of the old incarnation are
  // dropped, its writers closed with not_found
  pure def relaunch(s: St): St =
    val old = s.liveInc
    val s1 = { ...s, liveInc: s.maxInc + 1, maxInc: s.maxInc + 1,
               grants: if (BUG != "carried_to_new_incarnation") s.grants
                       else s.grants.keys().mapBy(k =>
                         if (k._2 == s.maxInc + 1) s.grants.get((k._1, old)) else s.grants.get(k)) }
    if (lister(s1) == "") s1
    else {
      val stale = CLIENTS.exists(c => grantOf(s1, c, old).rights != Set())
      if (not(stale)) s1
      else {
        val s2 = CLIENTS.fold(s1, (acc, c) =>
          if (acc.writers.get((c, old)).open) closeWriter(acc, (c, old), "not_found") else acc)
        val s3 = { ...s2, grants: s2.grants.keys().mapBy(k => if (k._2 == old) noGrant else s2.grants.get(k)) }
        acknowledge(enforce(s3))
      }
    }

  // the host answers a begun frame: the bytes accepted ([ok]) while the
  // incarnation is live; the attachment closed (not_found) after it ended;
  // or a refusal (its input queue full)
  pure def hostAnswer(s: St, k: int, ok: bool): St =
    val x = s.reqs.get(k)
    val a = if (not(ok)) "slow_consumer" else if (x.inc == s.liveInc) "written" else "not_found"
    val s1 = answerReq(s, k, a)
    if (a == "written") { ...s1, typed: s1.typed.union(Set(k)) } else s1

  // a stop: every writer closes, the queued requests and those in hand end
  // with shutting_down, the begun ones get the host's answer; the clients
  // read their last frames before their connections close
  pure def stopAll(s: St): St =
    val s1 = { ...s, stopping: true }
    val s2 = tuples(CLIENTS, INCARNATIONS).fold(acknowledge(s1), (acc, key) =>
      if (acc.writers.get(key).open) closeWriter(acc, key, "shutting_down") else acc)
    s2.reqs.keys().fold(s2, (acc, k) => {
      val x = acc.reqs.get(k)
      if (x.status == "inHand") answerReq(acc, k, "shutting_down")
      else if (x.status == "begun") hostAnswer(acc, k, true)
      else acc
    })

  // ------------------------------------------------------------ the state

  pure val init0: St = {
    paired: CLIENTS, liveInc: 1, maxInc: 1,
    // a holds input and resize on the first incarnation; b holds output only
    grants: tuples(CLIENTS, INCARNATIONS).mapBy(k =>
      if (k == ("a", 1)) { rights: Set("list", "input", "resize"), inStamp: 1, rzStamp: 2 }
      else if (k == ("b", 1)) { rights: Set("list", "output"), inStamp: 0, rzStamp: 0 }
      else noGrant),
    nextStamp: 3,
    writers: tuples(CLIENTS, INCARNATIONS).mapBy(k => { gen: 0, open: false }),
    nextGen: 1,
    reqs: Map(), nextReq: 0,
    ownerGranted: Set(("a", 1)),
    stopping: false, turns: 0,
    begun: List(), typed: Set(),
  }

  pure val noAct: Act = { name: "init", client: "", inc: 0, rights: Set(), req: -1, ok: false }

  pure def observe(s: St, result: str): Obs = {
    result: result,
    answers: s.reqs.keys().mapBy(k => s.reqs.get(k).seen),
    begun: s.begun,
    typed: s.typed,
  }

  action init = all {
    st' = init0,
    act' = noAct,
    obs' = observe(init0, "ok"),
  }

  action env(a: Act, s: St, r: str): bool =
    val s1 = { ...s, turns: s.turns + 1 }
    all {
      st' = s1,
      act' = a,
      obs' = observe(s1, r),
    }

  pure def mkAct(name: str, c: str, i: int, rights: Set[str], k: int, ok: bool): Act =
    { name: name, client: c, inc: i, rights: rights, req: k, ok: ok }

  action doSend(c: str, i: int): bool = all {
    not(st.stopping), st.paired.contains(c), st.nextReq < MAX_REQS, i <= st.maxInc,
    env(mkAct("send", c, i, Set(), st.nextReq, false), send(st, c, i), "ok"),
  }

  // the writer's check, then the frame begun on the host, or the request
  // answered
  action doBegin(k: int): bool = all {
    st.reqs.keys().contains(k),
    val x = st.reqs.get(k)
    all {
      x.status == "inHand",
      val pass = if (BUG == "check_at_request_only") true else allowed(st, x)
      val s =
        if (pass) {
          ...st,
          reqs: st.reqs.set(k, { ...x, status: "begun",
                                 beganUnadmitted: not(trulyAdmitted(st, x)) or not(st.paired.contains(x.client)),
                                 beganAfterAck: x.ackRevoked }),
          begun: st.begun.append(k),
        }
        else answerReq(st, k, notBegun(st))
      env(mkAct("begin", x.client, x.inc, Set(), k, false), takeAll(s), "ok"),
    },
  }

  action doAnswer(k: int, ok: bool): bool = all {
    st.reqs.keys().contains(k),
    val x = st.reqs.get(k)
    all {
      x.status == "begun",
      env(mkAct("answer", x.client, x.inc, Set(), k, ok), takeAll(hostAnswer(st, k, ok)), "ok"),
    },
  }

  action doGrant(c: str, i: int, rights: Set[str]): bool = all {
    not(st.stopping), i <= st.maxInc,
    val r = setGrant(st, c, i, rights)
    env(mkAct("grant", c, i, rights, -1, false), takeAll(r._1), r._2),
  }

  action doUnpair(c: str): bool = all {
    not(st.stopping), st.paired.contains(c),
    env(mkAct("unpair", c, 0, Set(), -1, false), takeAll(acknowledge(unpairOne(st, c))), "ok"),
  }

  action doLogoutAll: bool = all {
    not(st.stopping), st.paired != Set(),
    val s = CLIENTS.fold(st, (acc, c) => if (acc.paired.contains(c)) unpairOne(acc, c) else acc)
    env(mkAct("logout_all", "", 0, Set(), -1, false), takeAll(acknowledge(s)), "ok"),
  }

  action doRelaunch: bool = all {
    not(st.stopping), st.maxInc < 2,
    env(mkAct("relaunch", lister(st), st.maxInc + 1, Set(), -1, false), takeAll(relaunch(st)), "ok"),
  }

  action doStop: bool = all {
    not(st.stopping),
    env(mkAct("stop", "", 0, Set(), -1, false), stopAll(st), "ok"),
  }


  // the owner's withdrawals of every pairing and the stop wait for the run
  // to have gone some way
  pure val LATE = 12

  // the writers' steps pick among the requests in hand or begun, so that
  // they are not drowned in the owner's choices
  pure def inFlight(s: St): Set[int] =
    s.reqs.keys().filter(k => s.reqs.get(k).status == "inHand" or s.reqs.get(k).status == "begun")

  action step = {
    nondet c = CLIENTS.oneOf()
    nondet i = INCARNATIONS.oneOf()
    nondet k = (if (inFlight(st) == Set()) Set(-1) else inFlight(st)).oneOf()
    nondet rights = RIGHT_SETS.oneOf()
    nondet ok = Set(true, false).oneOf()
    any {
      doSend(c, i), doBegin(k), doAnswer(k, ok), doGrant(c, i, rights), all { st.turns >= 6, doRelaunch },
      all { st.turns >= LATE - 4, doUnpair(c) }, all { st.turns >= LATE, doLogoutAll },
      all { st.turns >= LATE, doStop },
    }
  }

  // ------------------------------------------------------------ invariants

  def allReqs(p: (Req) => bool): bool = st.reqs.keys().forall(k => p(st.reqs.get(k)))

  // (1) no frame is begun under a ticket whose grant no longer holds its
  // right, under the stamp the ticket was given, at that moment
  val noBeginUnadmitted = allReqs(x => not(x.beganUnadmitted))

  // (2) once a change that withdrew a ticket (a revocation, a reduction, an
  // unpairing, a retirement, a stop) is acknowledged, no frame of a request
  // authorized before it is begun
  val noBeginAfterRevocation = allReqs(x => not(x.beganAfterAck))

  // (3) a ticket is given, and so a frame begun, only on the incarnation the
  // owner gave input to that client on: never carried to a later one
  val ticketOnGrantedIncarnation = allReqs(x => x.ticketed implies x.ownerGave)

  // (4) input is never usable through output alone
  val inputNeedsInputRight = allReqs(x => x.ticketed implies x.authRights.contains("input"))

  // (5) every request gets exactly one answer, and has one once the server
  // stopped; a begun frame is the only one of its writer
  val oneAnswer = and {
    allReqs(x => x.answers <= 1 and ((x.status == "done") iff (x.answers == 1))),
    st.stopping implies allReqs(x => x.status == "done"),
    tuples(CLIENTS, INCARNATIONS).forall(key => {
      st.reqs.keys().filter(k => {
        val x = st.reqs.get(k)
        x.client == key._1 and x.inc == key._2 and (x.status == "inHand" or x.status == "begun")
      }).size() <= 1
    }),
  }

  // (6) the acknowledgement of a withdrawal comes after the requests it
  // withdrew that were still queued were answered
  val withdrawalResolvesQueue = allReqs(x => not(x.ackRevoked and (x.status == "queued" or (x.status == "inHand" and x.seen == ""))))

  // a closed writer holds no queued request
  val closedWriterEmpty = allReqs(x => x.status == "queued" implies st.writers.get((x.client, x.inc)) == { gen: x.gen, open: true })

  val safety = and {
    noBeginUnadmitted,
    noBeginAfterRevocation,
    ticketOnGrantedIncarnation,
    inputNeedsInputRight,
    oneAnswer,
    withdrawalResolvesQueue,
    closedWriterEmpty,
  }

  // ------------------------------------------------------------- scenarios
  //
  // Each scenario holds every invariant on the server as it is, and breaks
  // the one it names on its broken variant. They are replayed on the server
  // too.

  // [p] holds on the server as it is and on every variant but [bugs], which break it
  def caught(bugs: Set[str], p: bool): bool = if (bugs.contains(BUG)) not(p) else p
  def holds2(bug: str, p: bool): bool = caught(Set(bug), p)

  // Withdrawal answers both requests before the pending host check returns.
  run revokeInHandTest =
    init
      .then(doSend("a", 1))
      .then(doSend("a", 1))
      .then(doGrant("a", 1, Set("list")))
      .expect(caught(Set("lazy_revoke"), safety))
      .then(doBegin(0))
      .expect(caught(Set("check_at_request_only"), noBeginAfterRevocation)
              and (BUG == "lazy_revoke" or obs.answers.get(1) == "revoked"))

  // input removed, resize kept: the writer stays open; input given anew: a
  // request authorized under the earlier grant never revives, the one sent
  // under the new grant is taken next
  run regrantNoReviveTest =
    init
      .then(doSend("a", 1))
      .then(doGrant("a", 1, Set("list", "resize")))
      .then(doGrant("a", 1, Set("list", "input", "resize")))
      .then(doSend("a", 1))
      .then(doBegin(0))
      .expect(caught(Set("stamp_ignored", "check_at_request_only"), noBeginAfterRevocation and noBeginUnadmitted)
              and (BUG != "none" or (obs.answers.get(0) == "revoked" and st.reqs.get(1).status == "inHand")))
      // The broken variants may have begun the withdrawn request instead.
      .then(if (st.reqs.get(0).status == "begun") doAnswer(0, true) else doBegin(1))
      .expect(BUG != "none" or st.reqs.get(1).status == "begun")
      .then(if (st.reqs.get(1).status == "begun") doAnswer(1, true) else doBegin(1))
      .expect(BUG != "none" or (obs.answers.get(0) == "revoked" and obs.answers.get(1) == "written" and obs.typed == Set(1)))

  run regrantWhileBegunTest =
    init
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doGrant("a", 1, Set()))
      .then(doGrant("a", 1, Set("list", "input", "resize")))
      .then(doSend("a", 1))
      .expect(oneAnswer and st.reqs.get(1).status == "queued")
      .then(doAnswer(0, true))
      .then(doBegin(1))
      .then(doAnswer(1, true))
      .expect(obs.typed == Set(0, 1) and obs.answers.get(0) == "written" and obs.answers.get(1) == "written")

  // a request sent under a new grant goes through
  run newGrantWritesTest =
    init
      .then(doGrant("a", 1, Set()))
      .then(doGrant("a", 1, Set("list", "input")))
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doAnswer(0, true))
      .then(doSend("a", 1))
      .then(doBegin(1))
      .then(doAnswer(1, false))
      .expect(safety and obs.answers.get(0) == "written" and obs.answers.get(1) == "slow_consumer"
              and obs.typed == Set(0) and obs.begun == [0, 1])

  // a reduction while requests wait behind one in hand: they are answered
  // before the acknowledgement
  run reductionResolvesQueueTest =
    init
      .then(doSend("a", 1))
      .then(doSend("a", 1))
      .then(doSend("a", 1))
      .then(doGrant("a", 1, Set("list", "resize")))
      .expect(holds2("lazy_revoke", withdrawalResolvesQueue))

  // Retirement withdraws the ticket already taken by the writer. Requests
  // still in its queue refer to an incarnation that no longer exists.
  run retireWhileAttachingTest =
    init
      .then(doSend("a", 1))
      .then(doSend("a", 1))
      .then(doRelaunch)
      .expect(obs.answers.get(0) == "revoked" and obs.answers.get(1) == "not_found")
      .then(doBegin(0))
      .expect(BUG != "none" or (obs.begun == List() and obs.typed == Set()))

  // a relaunch: the old incarnation's writer closes, its begun frame gets
  // the host's answer; the new incarnation needs a grant of its own
  run relaunchNoCarryTest =
    init
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doSend("a", 1))
      .then(doRelaunch)
      .expect(obs.answers.get(1) == "not_found")
      .then(doAnswer(0, true))
      .then(doSend("a", 2))
      .expect(holds2("carried_to_new_incarnation", ticketOnGrantedIncarnation))
      .then(doGrant("a", 2, Set("list", "input")))
      .then(doSend("a", 2))
      .expect(BUG == "carried_to_new_incarnation" or safety)

  // output alone gives no input
  run outputAloneTest =
    init
      .then(doSend("b", 1))
      .expect(holds2("output_implies_input", inputNeedsInputRight))

  // a revocation ([] rights) while a frame is begun: the host's answer
  // stands; the request queued behind it is answered before the
  // acknowledgement
  run revokeWhileBegunTest =
    init
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doSend("a", 1))
      .then(doGrant("a", 1, Set()))
      .expect(caught(Set("lazy_revoke"), withdrawalResolvesQueue))
      .then(doAnswer(0, true))
      .expect(safety and obs.answers.get(0) == "written" and obs.typed == Set(0))

  // an unpairing with a frame begun and requests queued: the queued ones are
  // answered revoked, the begun one gets the host's answer, both before the
  // connection closes; another client goes on
  run unpairMidWriteTest =
    init
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doSend("a", 1))
      .then(doSend("a", 1))
      .then(doGrant("b", 1, Set("list", "input")))
      .then(doSend("b", 1))
      .then(doUnpair("a"))
      .then(doBegin(3))
      .then(doAnswer(3, true))
      .then(doAnswer(0, true))
      .expect(safety and obs.typed == Set(0, 3) and obs.begun == [0, 3]
              and obs.answers.get(0) == "written" and obs.answers.get(1) == "revoked"
              and obs.answers.get(2) == "revoked")

  // a stop: the queued request and the one in hand end with shutting_down,
  // the begun frame gets the host's answer
  run stopAnswersAllTest =
    init
      .then(doSend("a", 1))
      .then(doBegin(0))
      .then(doSend("a", 1))
      .then(doGrant("b", 1, Set("list", "input")))
      .then(doSend("b", 1))
      .then(doSend("a", 1))
      .then(doStop)
      .expect(safety and obs.answers.get(0) == "written" and obs.answers.get(1) == "shutting_down"
              and obs.answers.get(2) == "shutting_down" and obs.answers.get(3) == "shutting_down")

  // the logout of every device with requests in flight on both clients
  run logoutAllTest =
    init
      .then(doGrant("b", 1, Set("list", "output", "input")))
      .then(doSend("b", 1))
      .then(doSend("a", 1))
      .then(doBegin(1))
      .then(doLogoutAll)
      .expect(safety and obs.begun == [1] and obs.typed == Set() and obs.answers.get(0) == "revoked")
      .then(doBegin(0))
      .expect(BUG == "check_at_request_only" or (safety and obs.answers.get(0) == "revoked" and obs.begun == [1] and obs.typed == Set()))
      .then(doAnswer(1, true))
      .expect(BUG == "check_at_request_only" or (safety and obs.answers.get(0) == "revoked" and obs.answers.get(1) == "written"
              and obs.begun == [1] and obs.typed == Set(1)))
}

module lx_input_ok { import lx_input(BUG = "none").* }
module lx_input_check_at_request_only { import lx_input(BUG = "check_at_request_only").* }
module lx_input_stamp_ignored { import lx_input(BUG = "stamp_ignored").* }
module lx_input_lazy_revoke { import lx_input(BUG = "lazy_revoke").* }
module lx_input_carried_to_new_incarnation { import lx_input(BUG = "carried_to_new_incarnation").* }
module lx_input_output_implies_input { import lx_input(BUG = "output_implies_input").* }
