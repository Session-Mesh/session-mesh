// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Grants and output streams of the local session extension
// (docs/local-extension.md, "Output streams" and "Permissions"): a bounded
// model of what ocaml/local_extension/server/lx_server.ml decides.
//
// Two paired clients, one session with at most two incarnations, at most
// MAX_STREAMS streams. A stream holds a queue of abstract chunks (the replay,
// then live output), each carrying a marker; the writer takes one chunk at a
// time and checks the grant right before it begins the data frame. The owner
// grants, revokes, unpairs or logs every device out, and each action is
// acknowledged when its function returns.
//
// Two step relations:
// - [step] interleaves the environment's actions with the writer's, one chunk
//   at a time: the invariants are checked on it by simulation;
// - [replayStep] runs one environment action, then lets the writers run to
//   quiescence (a client that reads takes everything; a paused client whose
//   socket is full takes nothing). Its traces are replayed on the OCaml server
//   (lx_streams_itf.ml), which can force every one of its actions.
//
// BUG selects a deliberately broken variant, for the checker to show that
// the invariants catch it:
// - "none": the server as it is;
// - "check_before_lock": the grant checked in one step, the frame begun in a
//   later one, as a check made before taking the connection's write lock;
// - "retired_skips_revoke": the owner's revocation skips the streams of an
//   incarnation already retired (left the host's list);
// - "ended_not_overridden": only a revocation replaces a decided [ended], so
//   a stop leaves a stream that still drains with a writer that cannot make
//   progress;
// - "stop_no_drain": a stop closes the connections without waiting for the
//   clients that are behind (a fixed number of turns), so a paused client
//   that resumes within the stop's bound loses its final frame;
// - "replay_withdrawal_unenforced": removing [replay] leaves a stream whose
//   history is still queued to the per-chunk check alone, which a grant of
//   [replay] again, or the incarnation leaving the host's list, bypasses;
// - "logout_needs_read": the logout of every device forgets the paired
//   clients only when the read of the sign-in succeeds;
// - "cancel_before_admission": a cancel naming an output.open that still
//   waits for the host's answer finds no stream and is answered at once; the
//   stream is admitted afterwards and its output flows.;
// - "final_before_lock": the final frame chosen when its writer reaches the
//   connection's write lock, before it holds it ([doAwaitLock]), and written
//   later without a look at the ending, which a cancel may have replaced.
// - "admitted_on_request": output.admitted written when an output.open
//   arrives, before the host answered and the admission read the grant
//   again, so a request then refused or cancelled was announced.
//
// An output.open may wait for the host's answer ([doOpenPending], then
// [doAdmit]): the stream is then opening, with no observer and no chunk.
// While it waits, the host answers, a cancel names it, or the owner changes
// a grant (which the admission reads again); the other actions wait.
module lx_streams {
  const BUG: str

  pure val CLIENTS = Set("a", "b")
  pure val INCARNATIONS = Set(1, 2)
  pure val MAX_STREAMS = 3
  // live chunks a stream holds before slow_consumer, its replay aside
  pure val QMAX = 2
  pure val RIGHT_SETS = Set(Set(), Set("list"), Set("list", "output"), Set("list", "output", "replay"))

  type Chunk = { kind: str, mark: int }

  type Stream = {
    client: str,
    inc: int,
    snapshot: bool,
    stamp: int,
    queue: List[Chunk],
    seq: int,
    delivered: List[int],
    seen: List[int],
    ending: str,
    final: str,
    finalSeen: str,
    finals: int,
    observer: bool,
    retired: bool,
    checked: bool,
    sawLive: bool,
    ackRevoked: bool,
    ackReplay: bool,
    // ghost: a cancel naming the stream was answered
    ackCancel: bool,
    // waiting for the host's answer to its output.open
    opening: bool,
    // the host has not answered its output.open yet (it may answer after
    // a cancel ended the opening)
    hostPending: bool,
    dataAfterAck: bool,
    replayBad: bool,
    orderBad: bool,
    // ghost: closed by a stop without its final frame, its client reading
    // within the bound
    cutByStop: bool,
    // the final frame chosen before the write lock ("": none); only the
    // "final_before_lock" variant chooses it
    finalChosen: str,
    // its output.admitted is written (every client enables it), and seen
    announced: bool,
    announcedSeen: bool,
    // ghost: a cancel ended it while it waited for the host's answer
    openCancelled: bool,
    // ghost: output.admitted written after the answer to a cancel or the
    // acknowledgement of a revocation; a data frame begun before it
    announceBad: bool,
    dataUnannounced: bool,
  }

  type Grant = { rights: Set[str], stamp: int, since: int }

  type St = {
    paired: Set[str],
    connected: Set[str],
    closing: Set[str],
    reading: Set[str],
    full: Set[str],
    liveInc: int,
    maxInc: int,
    grants: (str, int) -> Grant,
    nextStamp: int,
    streams: int -> Stream,
    nextSid: int,
    stopping: bool,
    stopped: bool,
    marks: int,
    stuck: bool,
    turns: int,
  }

  type Act = { name: str, client: str, sid: int, inc: int, rights: Set[str], snapshot: bool }

  type View = { final: str, observer: bool, seen: List[int], admitted: bool }

  type Obs = { result: str, streams: int -> View }

  var st: St
  var act: Act
  var obs: Obs

  // ------------------------------------------------------------ the policy

  pure def rightsOf(s: St, c: str, i: int): Set[str] =
    if (s.grants.keys().contains((c, i))) s.grants.get((c, i)).rights else Set()

  // Lx_grants.still_admitted: the grant still holds output, under the stamp
  // the stream was admitted with
  pure def stillAdmitted(s: St, x: Stream): bool =
    rightsOf(s, x.client, x.inc).contains("output") and s.grants.get((x.client, x.inc)).stamp == x.stamp

  // the check right before a chunk is written
  pure def admitted(s: St, x: Stream, kind: str): bool = and {
    s.paired.contains(x.client),
    not(s.closing.contains(x.client)),
    not(s.stopping),
    x.retired or (stillAdmitted(s, x) and (kind == "live" or rightsOf(s, x.client, x.inc).contains("replay"))),
  }

  // Only [ended] keeps the queue; any other decided ending stands, and
  // [ended] is replaced by any other ending.
  pure def finish(x: Stream, e: str): Stream =
    val overridable =
      x.ending == "none" or (x.ending == "ended" and e != "ended" and (BUG != "ended_not_overridden" or e == "revoked"))
    // (a chunk already checked, in the broken variant, stays in hand)
    if (overridable) { ...x, ending: e, queue: if (e == "ended") x.queue else if (x.checked) [x.queue.head()] else List() } else x

  // ------------------------------------------------------------ the writer

  // A data frame is begun: the ghost flags record what the invariants forbid.
  pure def deliver(x: Stream, c: Chunk): Stream = {
    ...x,
    queue: x.queue.tail(),
    seq: x.seq + 1,
    delivered: x.delivered.append(c.mark),
    checked: false,
    sawLive: x.sawLive or c.kind == "live",
    dataAfterAck: x.dataAfterAck or x.ackRevoked or x.ackCancel,
    replayBad: x.replayBad or (c.kind == "replay" and (not(x.snapshot) or x.ackReplay)),
    dataUnannounced: x.dataUnannounced or not(x.announced),
    orderBad: x.orderBad or (c.kind == "replay" and x.sawLive),
  }

  pure def writable(x: Stream): bool = x.final == "" and x.ending != "broken"

  // One turn of the writer of stream [x]: a data frame (the check and the
  // frame in one step, under the lock), the ending decided when the check
  // fails, or the final frame. [stuck]: the check failed and nothing changed.
  pure def writeOne(s: St, x: Stream): (Stream, bool) =
    if (not(writable(x))) (x, false)
    // output.admitted first, checked under the lock as a chunk is; an opening
    // stream is not admitted yet (in the broken variant, it was written at
    // the request)
    else if (not(x.opening) and not(x.announced) and (x.ending == "none" or x.ending == "ended")) {
      if (admitted(s, x, "live"))
        ({ ...x, announced: true, announceBad: x.announceBad or x.ackCancel or x.ackRevoked }, false)
      else {
        val y = finish(x, if (s.stopping) "shutting_down" else "revoked")
        (y, y == x)
      }
    }
    else if (x.queue.length() > 0 and (x.ending == "none" or x.ending == "ended")) {
      val c = x.queue.head()
      if (admitted(s, x, c.kind)) (deliver(x, c), false)
      else {
        val y = finish(x, if (s.stopping) "shutting_down" else "revoked")
        (y, y == x)
      }
    }
    // (a final frame chosen before the lock, in the broken variant, is the
    // one written)
    else if (x.ending != "none")
      ({ ...x, final: if (x.finalChosen != "") x.finalChosen else x.ending, finals: x.finals + 1, observer: false }, false)
    else (x, false)

  // the writer runs until it waits (at most output.admitted, a replay chunk,
  // QMAX live ones and the final frame)
  pure def drainStream(s: St, x: Stream): (Stream, bool) =
    range(0, QMAX + 4).foldl((x, false), (acc, _i) => {
      if (acc._2) acc
      else {
        val r = writeOne(s, acc._1)
        (r._1, r._2)
      }
    })

  pure def canWrite(s: St, x: Stream): bool = s.connected.contains(x.client) and not(s.full.contains(x.client))

  // every writer that can write runs to quiescence; a client that reads sees
  // what was written; a connection closed by an unpairing goes once its
  // streams' final frames are written
  pure def flush(s: St): St =
    val drained = s.streams.keys().fold(s, (acc, k) => {
      val x = acc.streams.get(k)
      if (canWrite(acc, x)) {
        val r = drainStream(acc, x)
        { ...acc, streams: acc.streams.set(k, r._1), stuck: acc.stuck or r._2 }
      } else acc
    })
    val seen = { ...drained, streams: drained.streams.keys().mapBy(k => {
      val x = drained.streams.get(k)
      if (drained.reading.contains(x.client) and drained.connected.contains(x.client))
        { ...x, seen: x.delivered, finalSeen: x.final, announcedSeen: x.announced }
      else x
    }) }
    val gone = seen.closing.filter(c => seen.streams.keys().forall(k => {
      val x = seen.streams.get(k)
      x.client != c or not(writable(x))
    }))
    { ...seen, connected: seen.connected.exclude(gone), closing: seen.closing.exclude(gone),
      reading: seen.reading.exclude(gone), full: seen.full.exclude(gone) }

  // ---------------------------------------------------- the environment

  pure def mapStreams(s: St, f: (Stream) => Stream): St =
    { ...s, streams: s.streams.keys().mapBy(k => f(s.streams.get(k))) }

  pure def noStream(c: str, i: int, snap: bool, stamp: int, mark: int): Stream = {
    client: c, inc: i, snapshot: snap, stamp: stamp,
    queue: if (snap) [{ kind: "replay", mark: mark }] else List(),
    seq: 0, delivered: List(), seen: List(), ending: "none", final: "", finalSeen: "", finals: 0,
    observer: true, retired: false, checked: false, sawLive: false,
    ackRevoked: false, ackReplay: false, ackCancel: false, opening: false, hostPending: false,
    dataAfterAck: false, replayBad: false, orderBad: false,
    cutByStop: false, finalChosen: "",
    announced: false, announcedSeen: false, openCancelled: false, announceBad: false, dataUnannounced: false,
  }

  // the refusal an output.open is answered with ("": none)
  pure def refusal(s: St, c: str, snap: bool): str =
    val r = rightsOf(s, c, s.liveInc)
    if (not(s.paired.contains(c))) "not_paired"
    else if (s.liveInc == 0 or not(r.contains("list"))) "not_found"
    else if (not(r.contains("output"))) "forbidden"
    else if (snap and not(r.contains("replay"))) "forbidden"
    else ""

  // output.open: the refusal it is answered with, or the new stream
  pure def openStream(s: St, c: str, snap: bool): (St, str) =
    val no = refusal(s, c, snap)
    if (no != "") (s, no)
    else {
      val x = noStream(c, s.liveInc, snap, s.grants.get((c, s.liveInc)).stamp, 100 + s.nextSid)
      ({ ...s, streams: s.streams.put(s.nextSid, x), nextSid: s.nextSid + 1 }, "ok")
    }

  // The host writes to one observer: a little output to a client that reads;
  // a flood (more than the socket holds) to a paused one, which fills its
  // socket; past the bound, slow_consumer.
  pure def output(s: St, k: int): St =
    val x = s.streams.get(k)
    val mark = s.marks + 1
    val chunk = { kind: "live", mark: mark }
    val paused = not(s.reading.contains(x.client))
    val over =
      if (paused) s.full.contains(x.client) and x.queue.select(c => c.kind == "live").length() > 0
      else x.queue.select(c => c.kind == "live").length() >= QMAX
    val y = if (over) finish(x, "slow_consumer") else { ...x, queue: x.queue.append(chunk) }
    { ...s, streams: s.streams.set(k, y), marks: mark,
      full: if (paused and not(over)) s.full.union(Set(x.client)) else s.full }

  // set_grant: the policy changes, then its streams end before the answer
  pure def setGrant(s: St, c: str, i: int, rights: Set[str]): (St, str) =
    if (not(s.paired.contains(c))) (s, "not_found")
    else if (rights != Set() and i != s.liveInc) (s, "not_found")
    else {
      val old = s.grants.get((c, i))
      val keep = old.rights.contains("output") and rights.contains("output")
      val stamp = if (keep) old.stamp else if (rights.contains("output")) s.nextStamp else 0
      val g = { rights: rights, stamp: stamp, since: if (rights == Set()) old.since else i }
      val s1 = { ...s, grants: s.grants.set((c, i), g),
                 nextStamp: if (not(keep) and rights.contains("output")) s.nextStamp + 1 else s.nextStamp }
      val marked = mapStreams(s1, x =>
        if (x.client == c and x.inc == i)
          { ...x, ackRevoked: x.ackRevoked or not(rights.contains("output")),
                  ackReplay: x.ackReplay or not(rights.contains("replay")) }
        else x)
      val enforced = mapStreams(marked, x =>
        // an opening stream is not admitted yet: its admission reads the
        // grant again
        if (x.opening) x
        else if (not(x.retired) and x.final == "" and not(stillAdmitted(marked, x))) finish(x, "revoked")
        else if (x.retired and BUG != "retired_skips_revoke" and x.client == c and x.inc == i
                 and not(rights.contains("output"))) finish(x, "revoked")
        // a stream that has not begun all of its history ends when [replay]
        // goes, live or retired: neither a later grant of [replay] nor a
        // retirement lets the rest out
        else if (BUG != "replay_withdrawal_unenforced" and x.client == c and x.inc == i and x.final == ""
                 and not(rights.contains("replay")) and x.queue.select(ch => ch.kind == "replay").length() > 0)
          finish(x, "revoked")
        else x)
      (enforced, "ok")
    }

  // unpair and the logout of every device: the client's grants go, its
  // streams end with revoked, its connection closes once their final frames
  // are written
  pure def unpairOne(s: St, c: str): St =
    val s1 = { ...s, paired: s.paired.exclude(Set(c)),
               grants: s.grants.keys().mapBy(k => if (k._1 == c) { ...s.grants.get(k), rights: Set(), stamp: 0 } else s.grants.get(k)),
               closing: if (s.connected.contains(c)) s.closing.union(Set(c)) else s.closing }
    mapStreams(s1, x => if (x.client == c) finish({ ...x, ackRevoked: true, ackReplay: true }, "revoked") else x)

  // the host's X for the live incarnation, or a new incarnation replacing it
  pure def endLive(s: St): St =
    mapStreams(s, x => if (x.inc == s.liveInc and x.ending == "none") finish(x, "ended") else x)

  // sessions.list: the grants of incarnations that left the host's list are
  // dropped, and their streams are retired
  pure def listSessions(s: St): St =
    val stale = s.grants.keys().filter(k => k._2 != s.liveInc and s.grants.get(k).rights != Set())
    if (stale == Set()) s
    else {
      val s1 = { ...s, grants: s.grants.keys().mapBy(k =>
        if (stale.contains(k)) { ...s.grants.get(k), rights: Set(), stamp: 0 } else s.grants.get(k)) }
      mapStreams(s1, x => if (x.inc != s.liveInc) { ...x, retired: true } else x)
    }

  pure def disconnect(s: St, c: str): St =
    val s1 = { ...s, connected: s.connected.exclude(Set(c)), reading: s.reading.exclude(Set(c)),
               full: s.full.exclude(Set(c)), closing: s.closing.exclude(Set(c)) }
    mapStreams(s1, x => if (x.client == c and writable(x)) { ...x, ending: "broken", queue: List(), observer: false } else x)

  pure def stopEnv(s: St): St =
    mapStreams({ ...s, stopping: true }, x => if (writable(x)) finish(x, "shutting_down") else x)

  // ------------------------------------------------------------ the state

  pure val init0: St = {
    paired: CLIENTS, connected: CLIENTS, closing: Set(), reading: CLIENTS, full: Set(),
    liveInc: 1, maxInc: 1,
    // the owner granted every right on the first incarnation to both clients
    grants: tuples(CLIENTS, INCARNATIONS).mapBy(k =>
      if (k._2 == 1) { rights: Set("list", "output", "replay"), stamp: if (k._1 == "a") 1 else 2, since: 1 }
      else { rights: Set(), stamp: 0, since: 0 }),
    nextStamp: 3, streams: Map(), nextSid: 0, stopping: false, stopped: false, marks: 0, stuck: false, turns: 0,
  }

  pure val noAct: Act = { name: "init", client: "", sid: -1, inc: 0, rights: Set(), snapshot: false }

  pure def observe(s: St, result: str): Obs = {
    result: result,
    streams: s.streams.keys().mapBy(k => {
      val x = s.streams.get(k)
      { final: x.finalSeen, observer: x.observer, seen: x.seen, admitted: x.announcedSeen }
    }),
  }

  action init = all {
    st' = init0,
    act' = noAct,
    obs' = observe(init0, "ok"),
  }

  // one environment action: [s] the state it leads to before the writers
  // run, [r] its answer
  action env(name: str, c: str, k: int, i: int, rights: Set[str], snap: bool, s: St, r: str, quiesce: bool): bool =
    val s1 = { ...(if (quiesce) flush(s) else s), turns: s.turns + 1 }
    all {
      st' = s1,
      act' = { name: name, client: c, sid: k, inc: i, rights: rights, snapshot: snap },
      obs' = observe(s1, r),
    }

  // a stream, or a placeholder for an id not yet used
  pure def streamOr(s: St, k: int): Stream =
    if (s.streams.keys().contains(k)) s.streams.get(k) else { ...noStream("", 0, false, 0, 0), final: "none" }

  // a paused client opens only what it will not be refused: the refusal
  // could not be read before it reads again
  def openable(c: str, snap: bool): bool = and {
    not(st.stopping), st.paired.contains(c), st.connected.contains(c), not(st.closing.contains(c)),
    st.nextSid < MAX_STREAMS, st.reading.contains(c) or openStream(st, c, snap)._2 == "ok",
  }

  def reads(c: str): bool = st.reading.contains(c) and st.connected.contains(c)

  // The environment's actions, one by one; [q]: let the writers run to
  // quiescence after it.
  action doOpen(c: str, snap: bool, q: bool): bool = all {
    not(st.stopping), noOpening, openable(c, snap),
    val r = openStream(st, c, snap)
    env("open", c, -1, st.liveInc, Set(), snap, r._1, r._2, q),
  }

  // no output.open waits for the host's answer
  def noOpening: bool = st.streams.keys().forall(k => not(st.streams.get(k).opening))

  // an output.open the host does not answer at once: the stream waits,
  // opening, with no observer
  action doOpenPending(c: str, snap: bool, q: bool): bool = all {
    not(st.stopping), noOpening, reads(c), openable(c, snap), refusal(st, c, snap) == "",
    val r = openStream(st, c, snap)
    val x = r._1.streams.get(st.nextSid)
    val s = { ...r._1, streams: r._1.streams.set(st.nextSid,
                { ...x, queue: List(), observer: false, opening: true, hostPending: true,
                  announced: BUG == "admitted_on_request" }) }
    env("open_pending", c, st.nextSid, st.liveInc, Set(), snap, s, "ok", q),
  }

  // the host answers an output.open: the admission reads the grant again;
  // the stream is admitted, or refused with its final frame. An answer that
  // comes after a cancel ended the opening changes nothing: the observation
  // is released at once.
  action doAdmit(k: int, q: bool): bool = all {
    not(st.stopping), st.streams.keys().contains(k),
    val x = streamOr(st, k)
    all {
      x.hostPending,
      val no = refusal(st, x.client, x.snapshot)
      val y =
        if (not(x.opening)) { ...x, hostPending: false }
        else if (no == "") {
          ...x, opening: false, hostPending: false, observer: true,
          stamp: st.grants.get((x.client, x.inc)).stamp,
          // admitted under the grant as it is now: an earlier change of
          // the grant was acknowledged before the stream existed
          ackRevoked: false, ackReplay: false,
          queue: if (x.snapshot) [{ kind: "replay", mark: 100 + k }] else List(),
        }
        else { ...x, opening: false, hostPending: false, ending: "refused", final: no, finals: x.finals + 1 }
      env("admit", x.client, k, x.inc, Set(), x.snapshot, { ...st, streams: st.streams.set(k, y) }, "ok", q),
    },
  }

  action doOutput(k: int, q: bool): bool = all {
    not(st.stopping), st.streams.keys().contains(k),
    val x = streamOr(st, k)
    all {
      x.ending == "none", x.observer, x.inc == st.liveInc, st.connected.contains(x.client),
      env("output", x.client, k, x.inc, Set(), false, output(st, k), "ok", q),
    },
  }

  action doPause(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, reads(c), not(st.closing.contains(c)),
    env("pause", c, -1, 0, Set(), false, { ...st, reading: st.reading.exclude(Set(c)) }, "ok", q),
  }

  action doResume(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, st.connected.contains(c), not(st.reading.contains(c)),
    env("resume", c, -1, 0, Set(), false,
        { ...st, reading: st.reading.union(Set(c)), full: st.full.exclude(Set(c)) }, "ok", q),
  }

  action doGrant(c: str, i: int, rights: Set[str], q: bool): bool = all {
    not(st.stopping), i <= st.maxInc,
    val r = setGrant(st, c, i, rights)
    env("grant", c, -1, i, rights, false, r._1, r._2, q),
  }

  action doUnpair(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, st.paired.contains(c),
    env("unpair", c, -1, 0, Set(), false, unpairOne(st, c), "ok", q),
  }

  // the logout of every device, acknowledged once it returns. [readOk]: the
  // read of the sign-in that follows it succeeds; an owner decision does not
  // depend on it (in the broken variant, a failed read leaves the clients
  // paired, their streams going on after the acknowledgement)
  action doLogoutAll(q: bool, readOk: bool): bool = all {
    not(st.stopping), noOpening, st.paired != Set(),
    val s =
      if (readOk or BUG != "logout_needs_read")
        CLIENTS.fold(st, (acc, d) => if (acc.paired.contains(d)) unpairOne(acc, d) else acc)
      else mapStreams(st, x => if (st.paired.contains(x.client)) { ...x, ackRevoked: true, ackReplay: true } else x)
    env(if (readOk) "logout_all" else "logout_all_unread", "", -1, 0, Set(), false, s, "ok", q),
  }

  action doExit(q: bool): bool = all {
    not(st.stopping), noOpening, st.liveInc > 0,
    env("exit", "", -1, st.liveInc, Set(), false, { ...endLive(st), liveInc: 0 }, "ok", q),
  }

  action doRelaunch(q: bool): bool = all {
    not(st.stopping), noOpening, st.maxInc < 2,
    env("relaunch", "", -1, st.maxInc + 1, Set(), false,
        { ...endLive(st), liveInc: st.maxInc + 1, maxInc: st.maxInc + 1 }, "ok", q),
  }

  action doList(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, reads(c), st.paired.contains(c), not(st.closing.contains(c)),
    env("list", c, -1, 0, Set(), false, listSessions(st), "ok", q),
  }

  action doCancel(k: int, q: bool): bool = all {
    not(st.stopping), st.streams.keys().contains(k),
    val x = streamOr(st, k)
    all {
      reads(x.client), writable(x),
      val y =
        if (not(x.opening)) finish({ ...x, ackCancel: true }, "cancelled")
        // the opening ends with its final frame, then the cancel is answered
        else if (BUG != "cancel_before_admission")
          { ...x, opening: false, ending: "cancelled", final: "cancelled", finals: x.finals + 1, ackCancel: true,
            openCancelled: true }
        // the broken variant: answered at once, the opening goes on
        else { ...x, ackCancel: true }
      env("cancel", x.client, k, 0, Set(), false, { ...st, streams: st.streams.set(k, y) }, "ok", q),
    },
  }

  action doDisconnect(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, st.connected.contains(c),
    env("disconnect", c, -1, 0, Set(), false, disconnect(st, c), "ok", q),
  }

  action doReconnect(c: str, q: bool): bool = all {
    not(st.stopping), noOpening, not(st.connected.contains(c)), st.paired.contains(c),
    env("reconnect", c, -1, 0, Set(), false,
        { ...st, connected: st.connected.union(Set(c)), reading: st.reading.union(Set(c)) }, "ok", q),
  }

  action envStep(q: bool): bool = {
    nondet c = CLIENTS.oneOf()
    nondet k = 0.to(MAX_STREAMS - 1).oneOf()
    nondet i = INCARNATIONS.oneOf()
    nondet rights = RIGHT_SETS.oneOf()
    nondet snap = Set(true, false).oneOf()
    nondet readOk = Set(true, false).oneOf()
    any {
      doOpen(c, snap, q), doOpenPending(c, snap, q), doAdmit(k, q), doOutput(k, q), doPause(c, q), doResume(c, q), doGrant(c, i, rights, q),
      all { st.turns >= LATE - 6, doUnpair(c, q) }, all { st.turns >= LATE, doLogoutAll(q, readOk) }, doExit(q), doRelaunch(q), doList(c, q),
      doCancel(k, q), doDisconnect(c, q), doReconnect(c, q),
    }
  }

  // a stop: the streams end, the clients take their last frames within the
  // stop's bound, then every connection closes. [late] names a paused client
  // whose socket is full and that does not read again before the bound ("":
  // none): its connection closes without its final frames. Every other
  // client, paused or not, reads within the bound.
  action stopAll(q: bool, late: str): bool = all {
    not(st.stopping), noOpening,
    late == "" or st.full.contains(late),
    val s1 = stopEnv(st)
    val lateSet = if (late == "") Set() else Set(late)
    val s2 =
      if (not(q)) s1
      else if (BUG == "stop_no_drain")
        // a fixed number of turns: only what fits in the sockets is written
        flush({ ...s1, reading: s1.connected.exclude(s1.full) })
      else flush({ ...s1, reading: s1.connected.exclude(lateSet), full: s1.full.intersect(lateSet) })
    val s3 = if (q) mapStreams({ ...s2, connected: Set(), reading: Set(), closing: Set(), stopped: true },
                               x => if (writable(x))
                                      { ...x, ending: "broken", observer: false, cutByStop: not(lateSet.contains(x.client)) }
                                    else x)
             else s2
    all {
      st' = s3,
      act' = { name: "stop", client: late, sid: -1, inc: 0, rights: Set(), snapshot: false },
      obs' = observe(s3, "ok"),
    }
  }

  // ------------------------------------------- the writer's own steps

  action writer: bool = {
    nondet k = 0.to(MAX_STREAMS - 1).oneOf()
    doWrite(k)
  }

  // one turn of the writer of stream [k]
  action doWrite(k: int): bool = {
    all {
      st.streams.keys().contains(k),
      val x = streamOr(st, k)
      all {
        st.connected.contains(x.client),
        if (BUG == "check_before_lock") {
          // the check, then the frame in a later step without a check
          val y =
            // (output.admitted as on the server as it is)
            if (not(x.announced) and not(x.checked)) writeOne(st, x)._1
            else if (x.checked and x.queue.length() > 0)
              deliver(x, x.queue.head())
            else if (writable(x) and x.queue.length() > 0 and (x.ending == "none" or x.ending == "ended")) {
              if (admitted(st, x, x.queue.head().kind)) { ...x, checked: true }
              else finish(x, if (st.stopping) "shutting_down" else "revoked")
            }
            else writeOne(st, x)._1
          all { st' = { ...st, streams: st.streams.set(k, y) }, act' = act, obs' = obs }
        } else {
          val r = writeOne(st, x)
          all { st' = { ...st, streams: st.streams.set(k, r._1), stuck: st.stuck or r._2 }, act' = act, obs' = obs }
        },
      },
    }
  }

  // the writer of stream [k], its final frame due, reaches the write lock
  // while another frame holds it: on the server as it is, nothing is decided
  // before the lock (no change); the broken variant chooses the final frame
  // here
  action doAwaitLock(k: int): bool = {
    all {
      st.streams.keys().contains(k),
      val x = streamOr(st, k)
      val y =
        if (BUG == "final_before_lock" and writable(x) and x.queue.length() == 0 and x.ending != "none")
          { ...x, finalChosen: x.ending }
        else x
      all { st' = { ...st, streams: st.streams.set(k, y) }, act' = act, obs' = obs },
    }
  }

  // a stop ends the run, and the logout of every device the pairings: both
  // wait for the run to have gone some way
  pure val LATE = 18

  action stopAny(q: bool): bool = {
    nondet late = Set("", "a", "b").oneOf()
    stopAll(q, late)
  }

  action step = any { envStep(false), all { st.turns >= LATE, stopAny(false) }, writer }

  action replayStep = any { envStep(true), all { st.turns >= LATE, stopAny(true) } }

  // ------------------------------------------------------------ invariants

  def allStreams(p: (Stream) => bool): bool = st.streams.keys().forall(k => p(st.streams.get(k)))

  // no data frame begins after the acknowledgement of the owner's action
  // that took output away from that client on that incarnation, live or
  // retired, nor after the answer to a cancel naming the stream
  val noDataAfterRevocation = allStreams(x => not(x.dataAfterAck))

  // replay frames only on a stream admitted with replay, whose replay right
  // still holds when each is begun
  val replayOnlyIfGranted = allStreams(x => not(x.replayBad) and (x.snapshot or x.queue.select(c => c.kind == "replay").length() == 0))

  // seq contiguous from 0, the replay before live output
  val seqContiguousReplayFirst = allStreams(x => not(x.orderBad) and x.seq == x.delivered.length())

  // a grant was given while its incarnation was live, never carried to a
  // later one; an open stream belongs to the live incarnation or a retired one
  val grantPerIncarnation = and {
    st.grants.keys().forall(k => st.grants.get(k).rights == Set() or (st.grants.get(k).since == k._2 and k._2 <= st.maxInc)),
    allStreams(x => x.ending != "none" or x.inc == st.liveInc),
  }

  // at most one final frame; after it, or once the connection is gone, the
  // host's observer is released; after a stop, every observer is
  val oneFinalObserverReleased = and {
    allStreams(x => x.finals <= 1 and ((x.final != "" or x.ending == "broken") implies not(x.observer))),
    st.stopped implies allStreams(x => not(x.observer) and (x.final != "" or x.ending == "broken")),
  }

  // no stream goes on for a client that is unpaired or whose connection closed
  val noStreamWithoutPairing = allStreams(x => x.ending == "none" implies (st.paired.contains(x.client) and st.connected.contains(x.client)))

  val boundsRespected = and {
    st.streams.keys().size() <= MAX_STREAMS,
    allStreams(x => x.queue.select(c => c.kind == "live").length() <= QMAX and x.queue.length() <= QMAX + 1),
  }

  // a writer with a chunk it may not write always decides an ending: it never
  // turns without progress
  val writerProgresses = not(st.stuck)

  // a stop closes a connection without its final frames only when its client
  // did not read within the bound
  val stopDrains = allStreams(x => not(x.cutByStop))

  // a stream named by a cancel that is answered while its final frame is not
  // written yet ends with cancelled, not with an [ended] the cancel replaced
  val cancelReplacesEnded = allStreams(x => not(x.ackCancel and x.final == "ended"))

  // output.admitted only for a stream the admission let in: never on a
  // refusal, nor on an opening a cancel ended, nor after the answer to a
  // cancel or the acknowledgement of a revocation
  val admittedOnlyOnAdmission =
    allStreams(x => x.announced implies not(x.ending == "refused" or x.openCancelled or x.announceBad))

  // output.admitted before any data frame of its stream
  val admittedBeforeData = allStreams(x => not(x.dataUnannounced))

  val safety = and {
    noDataAfterRevocation,
    replayOnlyIfGranted,
    seqContiguousReplayFirst,
    grantPerIncarnation,
    oneFinalObserverReleased,
    noStreamWithoutPairing,
    boundsRespected,
    writerProgresses,
    stopDrains,
    cancelReplacesEnded,
    admittedOnlyOnAdmission,
    admittedBeforeData,
  }

  // ------------------------------------------------------------- scenarios
  //
  // Each scenario holds every invariant on the server as it is, and breaks
  // the one it names on its broken variant. The replay traces include these
  // scenarios, run with [replayStep]'s quiescence.

  def holds(bug: str, p: bool): bool = if (BUG == bug) not(p) else p

  // A revocation of an incarnation that already left the host's list, while
  // its stream still has queued output: no data after the acknowledgement.
  run retiredThenRevokedTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doExit(true))
      .then(doList("b", true))
      .then(doGrant("a", 1, Set(), true))
      .expect(safety)
      .then(doResume("a", true))
      .expect(holds("retired_skips_revoke", noDataAfterRevocation))

  // A stop while an ended stream still drains: the stop decides its ending,
  // the writer never turns without progress.
  run stopWhileEndedDrainsTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doExit(true))
      .expect(safety)
      .then(stopAll(true, ""))
      .expect(holds("ended_not_overridden", writerProgresses))

  // A stop while a client is paused behind a full socket, then reads again
  // within the bound: its final frame reaches it, whole.
  run stopPausedReaderTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .expect(safety)
      .then(stopAll(true, ""))
      .expect(holds("stop_no_drain", stopDrains))

  // The same client paused past the bound: its connection closes without
  // the final frame, the other client's stream ends with shutting_down.
  run stopPastBoundTest =
    init
      .then(doOpen("a", false, true))
      .then(doOpen("b", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doOutput(1, true))
      .then(stopAll(true, "a"))
      .expect(safety)

  // The grant checked, then revoked and acknowledged, then the frame: only a
  // check made apart from the frame lets it through.
  run checkThenRevokeTest =
    init
      .then(doOpen("a", false, false))
      // its output.admitted
      .then(doWrite(0))
      .then(doOutput(0, false))
      .then(doWrite(0))
      .then(doOutput(0, false))
      .then(doWrite(0))
      .then(doWrite(0))
      .then(doGrant("a", 1, Set("list"), false))
      .then(doWrite(0))
      .then(doWrite(0))
      .expect(holds("check_before_lock", noDataAfterRevocation))

  // replay removed while the history waits behind a full socket: the history
  // is never sent, the other stream goes on
  run replayWithdrawnTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doOpen("a", true, true))
      .then(doGrant("a", 1, Set("list", "output"), true))
      .then(doResume("a", true))
      .then(doOutput(0, true))
      .expect(safety)

  // replay removed while the history waits behind a full socket, then
  // granted again before the client reads: no replay frame after the
  // removal's acknowledgement
  run replayRestoredTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doOpen("a", true, true))
      .then(doGrant("a", 1, Set("list", "output"), true))
      .then(doGrant("a", 1, Set("list", "output", "replay"), true))
      .then(doResume("a", true))
      .expect(holds("replay_withdrawal_unenforced", replayOnlyIfGranted))

  // replay removed while the history waits, then the incarnation ends and
  // leaves the list before the client reads: the retired stream sends no
  // replay frame either
  run replayRetiredTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doOpen("a", true, true))
      .then(doGrant("a", 1, Set("list", "output"), true))
      .then(doExit(true))
      .then(doList("b", true))
      .then(doResume("a", true))
      .expect(holds("replay_withdrawal_unenforced", replayOnlyIfGranted))

  // the logout of every device while the sign-in cannot be read, output
  // queued behind a full socket: no data frame after its acknowledgement
  run logoutAllUnreadTest =
    init
      .then(doOpen("a", false, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doLogoutAll(true, false))
      .then(doResume("a", true))
      .expect(holds("logout_needs_read", noDataAfterRevocation))

  // a relaunch mid-stream: the old incarnation's stream ends with its own
  // output; the new incarnation needs a grant of its own
  run relaunchMidStreamTest =
    init
      .then(doOpen("a", true, true))
      .then(doOutput(0, true))
      .then(doRelaunch(true))
      .then(doOpen("a", false, true))
      .then(doGrant("a", 2, Set("list", "output"), true))
      .then(doOpen("a", false, true))
      .then(doOutput(1, true))
      .then(doList("b", true))
      .expect(safety)

  // a paused client does not hold up another client's stream; it loses its
  // own with slow_consumer
  run stalledReaderIsolatedTest =
    init
      .then(doOpen("a", false, true))
      .then(doOpen("b", true, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doOutput(1, true))
      .then(doOutput(0, true))
      .then(doOutput(1, true))
      .then(doResume("a", true))
      .expect(safety)

  // the host ends a stream whose writer then waits for the write lock with
  // its final frame due; a cancel comes meanwhile: the stream ends with
  // cancelled, as the frame is chosen once the lock is held (a cancel that
  // cannot replace [ended], in "ended_not_overridden", breaks it too)
  run cancelWhileFinalAwaitsLockTest =
    init
      .then(doOpen("a", false, false))
      // its output.admitted
      .then(doWrite(0))
      .then(doExit(false))
      .then(doAwaitLock(0))
      .then(doCancel(0, false))
      .then(doWrite(0))
      .expect(if (BUG == "ended_not_overridden") not(cancelReplacesEnded)
              else holds("final_before_lock", cancelReplacesEnded))

  // a cancel while the output.open waits for the host, which answers
  // afterwards: the opening ends with cancelled before the cancel is
  // answered, and its history is never sent
  run cancelWhileOpeningTest =
    init
      .then(doOpenPending("a", true, true))
      .then(doCancel(0, true))
      .then(doAdmit(0, true))
      // (the cancel answered at once lets the stream be admitted, and
      // announced, after that answer: both invariants break)
      .expect(if (BUG == "cancel_before_admission") not(noDataAfterRevocation) and not(admittedOnlyOnAdmission)
              else noDataAfterRevocation and holds("admitted_on_request", admittedOnlyOnAdmission))

  // output.open answered later by the host: admitted, its history and its
  // output follow; another, whose grant loses output while the host is
  // asked, is refused once the host answers
  run openingAdmittedOrRefusedTest =
    init
      .then(doOpenPending("a", true, true))
      .then(doAdmit(0, true))
      .then(doOutput(0, true))
      .then(doOpenPending("b", false, true))
      .then(doGrant("b", 1, Set("list"), true))
      .then(doAdmit(1, true))
      .then(doOutput(0, true))
      .expect(if (BUG == "admitted_on_request") not(admittedOnlyOnAdmission) else safety)

  // a silent terminal: the client sees output.admitted, and nothing else,
  // until it cancels
  run admittedSilentTest =
    init
      .then(doOpenPending("a", false, true))
      .then(doAdmit(0, true))
      .expect(safety and obs.streams.get(0).admitted and obs.streams.get(0).seen == List())
      .then(doCancel(0, true))
      .expect(safety and obs.streams.get(0).final == "cancelled")

  // cancel, unpairing with output waiting, disconnect, reconnect, the
  // logout of every device, then a stop
  run ownerActionsTest =
    init
      .then(doOpen("a", false, true))
      .then(doOpen("b", false, true))
      .then(doOutput(1, true))
      .then(doCancel(1, true))
      .then(doPause("a", true))
      .then(doOutput(0, true))
      .then(doUnpair("a", true))
      .then(doResume("a", true))
      .then(doDisconnect("b", true))
      .then(doReconnect("b", true))
      .then(doLogoutAll(true, true))
      .then(stopAll(true, ""))
      .expect(safety)
}

module lx_streams_ok { import lx_streams(BUG = "none").* }
module lx_streams_check_before_lock { import lx_streams(BUG = "check_before_lock").* }
module lx_streams_retired_skips_revoke { import lx_streams(BUG = "retired_skips_revoke").* }
module lx_streams_ended_not_overridden { import lx_streams(BUG = "ended_not_overridden").* }
module lx_streams_stop_no_drain { import lx_streams(BUG = "stop_no_drain").* }
module lx_streams_replay_withdrawal_unenforced { import lx_streams(BUG = "replay_withdrawal_unenforced").* }
module lx_streams_logout_needs_read { import lx_streams(BUG = "logout_needs_read").* }
module lx_streams_cancel_before_admission { import lx_streams(BUG = "cancel_before_admission").* }
module lx_streams_final_before_lock { import lx_streams(BUG = "final_before_lock").* }
module lx_streams_admitted_on_request { import lx_streams(BUG = "admitted_on_request").* }
