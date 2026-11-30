// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Scenario tests of lifecycle.qnt: each run drives one flow step by step, checks where it ends,
// and checks every invariant on the way. Run with `quint test lifecycle_test.qnt --main lifecycle_test`.
module lifecycle_test {
  import lifecycle.* from "./lifecycle"

  // ---------------------------------------------------------------- native switch

  run nswitchCompletesTest =
    initSwitch
      .then(beginExecution(1)).expect(safety)
      .then(saveFence(true)).expect(safety and s.fences.get(1).present)
      .then(acquireFence("ok")).expect(safety and T("n1").fence != 0)
      .then(stopAgent("ok")).expect(safety and not(running("c1")))
      .then(carry("ok", true)).expect(safety and s.disk.contains(("c1", "B")))
      .then(startTarget("ok")).expect(safety and s.procs.exists(p => p.conv == "c1" and p.acct == "B"))
      .then(releaseFence("ok", true)).expect(safety and T("n1").fence == 0)
      .then(forgetFence).expect(safety and s.reqs.get(1).state == "completed"
                                and not(s.fences.get(1).present) and s.events.contains("nswitch-done"))

  // A clean carry refusal: the source restarts under A, then the fence is released.
  run nswitchUndoneTest =
    initSwitch
      .then(beginExecution(1)).then(saveFence(true)).then(acquireFence("ok"))
      .then(stopAgent("ok"))
      .then(carry("clean", false)).expect(safety and T("n1").fence != 0)
      .then(undoStart("ok")).expect(safety and s.procs.exists(p => p.conv == "c1" and p.acct == "A"))
      .then(releaseFence("ok", true))
      .then(forgetFence).expect(safety and s.reqs.get(1).state == "failed" and s.events.contains("undo-done"))

  // An uncertain stop keeps the fence and the evidence; the owner inspects, then recovers it.
  run nswitchUncertainStopKeepsFenceTest =
    initSwitch
      .then(beginExecution(1)).then(saveFence(true)).then(acquireFence("ok"))
      .then(stopAgent("uncLinger")).expect(safety and T("n1").fence != 0 and s.inspect.contains("c1")
                                          and s.fences.get(1).present and s.reqs.get(1).state == "failed")
      .then(ownerInspect("c1")).expect(safety and not(running("c1")))
      .then(recoverFence(1)).expect(safety and T("n1").fence == 0 and not(s.fences.get(1).present))
      .then(ownerTypeResume("n1")).expect(safety and running("c1"))

  // A web-server crash in the middle of a switch: the request stays executing, is never run again,
  // and is reported for inspection by the next process.
  run nswitchWebCrashTest =
    initSwitch
      .then(beginExecution(1)).then(saveFence(true)).then(acquireFence("ok")).then(stopAgent("ok"))
      .then(webCrash).then(webRestart).expect(safety and s.inspect.contains("c1")
                                             and s.reqs.get(1).state == "executing" and T("n1").fence != 0)
      .then(ownerInspect("c1"))
      .then(recoverFence(1)).expect(safety and T("n1").fence == 0 and s.reqs.get(1).execs == 1)

  // The deliberate defect (stepSwitchDefect): the uncertain stop read as a pre-signal refusal
  // releases the fence; the owner, told nothing was stopped, resumes the conversation beside the
  // agent the stop left running. The same steps reproduce traces/defect-early-release.itf.json.
  run defectEarlyReleaseTest =
    initSwitch
      .then(beginExecution(1)).then(saveFence(true)).then(acquireFence("ok"))
      .then(stopAgentDefect("uncLinger")).expect(s.op.phase == "releasing" and not(s.inspect.contains("c1")))
      .then(releaseFence("ok", true)).expect(s.earlyRelease and not(fenceSafety))
      .then(ownerTypeResume("n1")).expect(not(noDoubleRun))

  // ---------------------------------------------------------------- legacy switch, restart, replace

  run lswitchCompletesTest =
    initSwitch
      .then(beginExecution(2)).expect(safety and s.op.kind == "lswitch")
      .then(stopAgent("ok")).then(carry("ok", true))
      .then(startTarget("ok")).expect(safety and s.reqs.get(2).state == "completed"
                                      and s.procs.exists(p => p.conv == "c1" and p.acct == "B"))

  run restartInPlaceTest =
    init
      .then(ownerRelaunch("n1", "restart", "A")).then(stopAgent("ok"))
      .then(ownerTypeResume("n1"))        // input during the restart window
      .then(startTarget("ok")).expect(safety and s.events.contains("restart-done"))

  run replaceByStandbyTest =
    init
      .then(replaceBegin("n1")).then(standbyNew("n2", "ok")).then(killSource("ok"))
      .expect(safety and T("n2").conv == "c1" and not(T("n1").live))
      .then(startReplacement("ok")).expect(safety and s.procs.exists(p => p.conv == "c1" and p.at == "n2"))

  // ---------------------------------------------------------------- restore

  run exactRestoreTest =
    init
      .then(hostCrash).then(hostRestart).expect(safety and s.offers.get("n1").present)
      .then(exactBegin("n1", true, true, true)).expect(safety and s.offers.get("n1").intent != 0)
      .then(exactCreate("ok", true, true)).expect(safety and running("c1"))
      .then(exactComplete(true)).expect(safety and not(s.offers.get("n1").present) and s.events.contains("exact-done"))

  run exactRestoreRefusedWithdrawsIntentTest =
    init
      .then(hostCrash).then(hostRestart)
      .then(exactBegin("n1", true, true, true))
      .then(exactCreate("refused", false, true))
      .expect(safety and s.offers.get("n1").present and s.offers.get("n1").intent == 0)

  // A creation with an unknown outcome keeps the intent; the retry finds the session by its nonce.
  run exactRestoreRetryTest =
    init
      .then(hostCrash).then(hostRestart)
      .then(exactBegin("n1", true, true, true))
      .then(exactCreate("lost", true, true)).expect(safety and running("c1") and s.offers.get("n1").intent != 0)
      .then(webCrash).then(webRestart)
      .then(exactRetry("n1")).then(exactComplete(true)).expect(safety and not(s.offers.get("n1").present))

  run pageRestoreTest =
    init
      .then(hostCrash).then(hostRestart)
      .then(pageCreate("n1", "n2", "ok")).expect(safety and running("c1"))
      .then(pageComplete(true)).expect(safety and not(s.offers.get("n1").present))

  // ---------------------------------------------------------------- adopt, mail

  run adoptTest =
    init
      .then(adoptStop({ pid: 2, conv: "c2", acct: "A", at: EXT, inc: 0, fg: true }, true))
      .then(adoptStart("n2", "ok")).expect(safety and s.procs.exists(p => p.conv == "c2" and p.at == "n2"))

  // A wake queued for the old incarnation is refused after an in-place restart.
  run staleMailRefusedTest =
    init
      .then(enqueueMail("n1"))
      .then(ownerRelaunch("n1", "restart", "A")).then(stopAgent("ok")).then(startTarget("ok"))
      .then(deliverMail({ name: "n1", inc: 1 }))
      .expect(safety and s.events.contains("stale-mail-refused"))
}
