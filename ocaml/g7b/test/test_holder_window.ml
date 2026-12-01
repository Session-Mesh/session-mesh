(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The window between the stop and the start of an in-place restart. The
   session [w] runs conversation [U]; its agent is stopped ([stop_agent_if]
   gives the session a new [created] and keeps its nonce), then a History
   resume of [U] starts a new session ([new_session] with the conversation,
   whose launch claim asks the identity registry), then [w]'s agent is
   started again ([start_if]).

   The pieces are the real ones: G7b_relaunch's stop and start, G7b_session's
   launch claim, and the registry rules of Respawn_snapshot and Mesh_identity
   on an in-memory registry; only the PTY host is scripted. With Python's
   semantics (no carry, [~carry:false]) the claim answers [Active] and the
   resume starts a second process for [U]: the registry entry of [w] names
   the stopped incarnation, which the host no longer lists. With the holder
   carried across the stop, the claim answers [Held] and nothing is started,
   whether the claim's host list was read before or after the stop. A start
   the host refused puts the registry back as Python leaves it; after an
   acknowledged start or a lost start reply the conversation stays held. *)

open Double
module I = Mesh_identity
module RS = Respawn_snapshot

let uuid = "11111111-2222-3333-4444-555555555555"
let nonce = String.make 32 'a'
let old_created = 100.5
let new_created = 200.5
let registry = ref I.empty
let carry_enabled = ref true
let wall = ref 1_000.
let now () = !wall

(* The carry of the restart in progress, until it is settled, then the
   settled carries the wiring retains ([Holder_carry.retained]): what it
   passes to [Respawn_snapshot.record_change] ([~carried]). *)
let outstanding : RS.Holder_carry.t list ref = ref []
let settled : RS.Holder_carry.t list ref = ref []

(* [w]'s entry is bound to its created ([initial_created], as a listing
   leaves it) or keyed by its nonce alone (a launch claim no listing has
   bound yet). *)
let nonce_only = ref false

let float_of = function `Int i -> float_of_int i | `Float f -> f | _ -> nan

(* w's entry as a launch claim then a listing leave it: bound to its created,
   or (nonce_only) as the launch claim alone leaves it. *)
let initial () =
  let claim =
    {
      I.Claim.session = { name = "w"; created = (if !nonce_only then None else Some old_created); nonce = Some nonce };
      agent = "claude";
      id = uuid;
      source = I.Chosen;
      evidence = "launch:session_id";
      agent_started = None;
      holds_open = false;
    }
  in
  I.merge ~formats:RS.formats I.empty claim ~now:500.

module Relaunch_env = struct
  include Relaunch_vectors.Env

  let hold_across_stop ~source ~created =
    if not !carry_enabled then (
      hold_event "hold";
      Ok ignore)
    else
      let stopped =
        {
          I.name = (match field source "name" with `String s -> s | _ -> "");
          created = Some (float_of (field source "created"));
          nonce = (match field (field source "meta") "nonce" with `String s -> Some s | _ -> None);
        }
      in
      match RS.Holder_carry.carry !registry ~stopped ~created:(float_of created) ~now:(now ()) with
      | Error Registry_full ->
          hold_event "hold_refused";
          Error (G7b_error.conflict "Identity registry full")
      | Ok (after, carried) ->
          hold_event "hold";
          registry := after;
          outstanding := Option.to_list carried;
          Ok
            (fun () ->
              match carried with Some c -> registry := RS.Holder_carry.release !registry c | None -> ())

  let release_hold release =
    hold_event "release";
    outstanding := [];
    release ()

  let keep_hold _ =
    hold_event "keep";
    settled := List.map RS.Holder_carry.settled !outstanding @ !settled;
    outstanding := []
end

module Session_env = struct
  include Session_vectors.Env

  (* respawn.claim_identity(..., "chosen", ..., live=live, required=True) *)
  let claim_identity ~session ~agent ~sid ~evidence ~live =
    record [ `String "claim_identity"; session; `String agent; `String sid; `String evidence; `List live ];
    let input = { RS.c_session = session; c_agent = agent; c_id = sid; c_source = "chosen"; c_evidence = evidence } in
    let live = List.filter_map I.incarnation_of_json live in
    match RS.claim_change input ~live:(Some live) ~listed:(Some live) ~read_at:None ~fill_only:false ~now:(now ()) with
    | None -> Ok G7b_session.Other
    | Some change -> (
        let after, held = change !registry in
        registry := after;
        match RS.claim_outcome input ~held after with
        | Some `Held -> Ok G7b_session.Held
        | Some `Active -> Ok G7b_session.Active
        | Some `Contested | None -> Ok G7b_session.Other)

  let forget_identity session =
    record [ `String "forget_identity"; session ];
    Ok ()
end

module R = G7b_relaunch.Make (Relaunch_env)
module S = G7b_session.Make (Session_env)

let source = `Assoc [ ("name", `String "w"); ("created", `Float old_created); ("pid", `Int 4242); ("meta", `Assoc [ ("nonce", `String nonce) ]) ]
let w_after_stop = `Assoc [ ("name", `String "w"); ("created", `Float new_created); ("pid", `Int 4242); ("meta", `Assoc [ ("nonce", `String nonce) ]) ]
let w_after_stop_no_nonce = `Assoc [ ("name", `String "w"); ("created", `Float new_created); ("pid", `Int 4242); ("meta", `Assoc []) ]
let reply r = `Assoc [ ("reply", r) ]
let ok = reply (`Assoc [ ("ok", `Bool true) ])

let history_resume () =
  let start = G7b_launch.start ~base:"proj-claude" ~cwd:"/w" in
  S.new_session
    {
      start with
      command = Some ("claude --resume " ^ uuid);
      agent = Some "claude";
      known_agent = Some "claude";
      conversation = Some ("claude", uuid, "launch:history");
    }

let host_ops () =
  List.filter_map
    (function `List [ `String "host"; req ] -> Some (field req "op") | _ -> None)
    (List.rev !trace)

type outcome = {
  claim : (string, G7b_error.t) result;  (** The History resume in the window. *)
  after : (string, G7b_error.t) result;  (** A History resume once the restart ended. *)
  ops : json list;
  holder_after : I.entry list;
}

let w_before_stop = source
let new_reply = ok

(* A host list read just before the stop (it lists [w] at its old created)
   and recorded [Mesh_identity.grace] and more after the carry, with the
   outstanding carries ([exempt]) or none. *)
let stale_record ?(fresh = false) ~exempt () =
  wall := !wall +. I.grace +. 1.;
  let w = (`String "w", `Float old_created) in
  let seen, read_at =
    if fresh then ([], now () -. 1.) (* read after the carry: [w] has ended since *)
    else ([ w ], now () -. I.grace -. 2.)
  in
  let _, change =
    RS.record_change
      ~carried:(if exempt then !outstanding @ !settled else [])
      ~mesh:[] ~nonces:[ (w, nonce) ] ~seen ~after:(RS.load `Missing) ~now:(now ()) ~read_at
  in
  registry := change !registry;
  settled := List.filter (RS.Holder_carry.retained !registry) !settled

(* The stop, a History resume in the window (its host list read before or
   after the stop), the start ([start_reply]: acknowledged, refused, or
   lost), then another History resume once the restart ended. The host
   answers each step from its own script. [stale]: a stale host list
   recorded between the stop and the resume. *)
let window ?stale ?after_settle ?(initial_nonce_only = false) ~carry ~listed ~start_reply () =
  carry_enabled := carry;
  wall := 1_000.;
  outstanding := [];
  settled := [];
  nonce_only := initial_nonce_only;
  registry := initial ();
  reset (`Assoc [ ("stubs", `Assoc [ ("new_nonce", `List [ `Assoc [ ("ok", `String (String.make 32 'b')) ]; `Assoc [ ("ok", `String (String.make 32 'c')) ] ]) ]) ]);
  host_script := [ reply (`Assoc [ ("ok", `Bool true); ("created", `Float new_created) ]) ];
  let held =
    match R.stop_agent ~source ~known_agent:"claude" () with Ok h -> h | Error _ -> failwith "stop refused"
  in
  (* the registry file with the carried entry reads back as written *)
  let text = Yojson.Safe.to_string (I.to_json !registry) in
  if fst (I.of_json ~formats:RS.formats (Yojson.Safe.from_string text)) <> !registry then failwith "carried registry does not read back";
  Option.iter (fun exempt -> stale_record ~exempt ()) stale;
  let resume () =
    host_script := [ reply (`List [ listed ]); reply (`List [ listed ]); new_reply ];
    history_resume ()
  in
  let claim = resume () in
  host_script := [ start_reply ];
  let started =
    R.start_in_place ~source held ~cwd:"/w" ~command:("claude --resume " ^ uuid) ~agent:(Some "claude")
      ~known_agent:"claude" ~notice:None ~vibe:None ~account:None ~account_env:(`Assoc []) ()
  in
  R.settle held;
  ignore started;
  (* [after_settle]: a host list recorded a grace and more after the
     settlement, read before the carry (stale) or after it (fresh) *)
  Option.iter (fun (fresh, exempt) -> stale_record ~fresh ~exempt ()) after_settle;
  let holder_after = (!registry).entries in
  let after = resume () in
  { claim; after; ops = host_ops (); holder_after }

let failures = ref 0

let show o =
  if Sys.getenv_opt "HOLDER_WINDOW_DEBUG" <> None then
    Printf.printf "claim: %s\ntrace: %s\n"
      (match o.claim with Ok n -> n | Error e -> Yojson.Safe.to_string (G7b_error.to_json e))
      (Yojson.Safe.to_string (`List (List.rev !trace)))

let check name cond =
  if not cond then (
    incr failures;
    Printf.printf "FAIL %s\n" name)

let news ops = List.length (List.filter (( = ) (`String "new")) ops)
let running = Error (G7b_error.conflict "This conversation is already running (another session): nothing was started")
let acknowledged = ok
let refused = reply (`Assoc [ ("ok", `Bool false) ])
let lost = `Assoc [ ("fail", `String "unreachable") ]

let () =
  (* Python's semantics: the window is open. *)
  let py = window ~carry:false ~listed:w_after_stop ~start_reply:acknowledged () in
  show py;
  check "without the carry, the resume is started (respawn.claim_identity answers active)"
    (py.claim = Ok "proj-claude" && news py.ops >= 1 && List.mem (`String "start_if") py.ops);
  (* The holder carried across the stop: the resume is refused, nothing new is sent. *)
  let held = window ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "with the carry, the resume is refused as running" (held.claim = running);
  check "with the carry, no new session is sent in the window" (news held.ops = 0);
  check "with the carry, the restart's start is sent" (List.mem (`String "start_if") held.ops);
  check "after an acknowledged start, an entry names the new incarnation"
    (List.exists
       (fun (e : I.entry) -> e.session.created = Some new_created && e.id = Some uuid && e.state = I.Active)
       held.holder_after);
  check "after an acknowledged start, the conversation stays held" (held.after = running);
  (* A host list read before the stop: held as in Python. *)
  let early = window ~carry:true ~listed:w_before_stop ~start_reply:acknowledged () in
  check "a host list read before the stop: the resume is refused" (early.claim = running);
  let early_py = window ~carry:false ~listed:w_before_stop ~start_reply:acknowledged () in
  check "a host list read before the stop: Python refuses it too" (early_py.claim = running);
  (* A start refused by the host: the registry is Python's again. *)
  let no = window ~carry:true ~listed:w_after_stop ~start_reply:refused () in
  check "with the carry, the resume is refused while the start is pending" (no.claim = running);
  check "a refused start removes the carried entry" (no.holder_after = (initial ()).entries);
  let no_py = window ~carry:false ~listed:w_after_stop ~start_reply:refused () in
  check "after a refused start, a resume is answered as Python" ((no.after = Ok "proj-claude") = (no_py.after = Ok "proj-claude"));
  (* A start whose reply was lost: the agent may run, the conversation stays held. *)
  let unknown = window ~carry:true ~listed:w_after_stop ~start_reply:lost () in
  check "a lost start reply keeps the carried entry" (unknown.holder_after <> (initial ()).entries);
  check "after a lost start reply, the resume is refused" (unknown.after = running);
  (* An entry keyed by the nonce alone, and a host list that does not give
     [w]'s nonce: the copy keyed by the new created holds it. *)
  let bare_py = window ~initial_nonce_only:true ~carry:false ~listed:w_after_stop_no_nonce ~start_reply:acknowledged () in
  check "a nonce-only entry, a list without the nonce: Python starts the resume" (bare_py.claim = Ok "proj-claude");
  let bare = window ~initial_nonce_only:true ~carry:true ~listed:w_after_stop_no_nonce ~start_reply:acknowledged () in
  check "a nonce-only entry, a list without the nonce: the resume is refused" (bare.claim = running);
  check "a nonce-only entry, a list without the nonce: held after the start" (bare.after = running);
  let bare_nonce = window ~initial_nonce_only:true ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a nonce-only entry, a list with the nonce: the resume is refused" (bare_nonce.claim = running);
  let bare_no = window ~initial_nonce_only:true ~carry:true ~listed:w_after_stop_no_nonce ~start_reply:refused () in
  check "a nonce-only entry, a refused start: the registry is Python's" (bare_no.holder_after = (initial ()).entries);
  (* A host list read before the stop, recorded a grace after the carry:
     without the exemption the carried entry is pruned and the resume
     starts; the outstanding carry keeps it. *)
  let pruned = window ~stale:false ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a stale list recorded a grace later, not exempt: the carried entry is pruned" (pruned.claim = Ok "proj-claude");
  let kept = window ~stale:true ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a stale list recorded a grace later: the resume is refused" (kept.claim = running);
  check "a stale list recorded a grace later: held after the start" (kept.after = running);
  let kept_no = window ~stale:true ~carry:true ~listed:w_after_stop ~start_reply:refused () in
  check "a stale list, a refused start: the registry is Python's" (kept_no.holder_after = (initial ()).entries);
  check "a settled restart leaves no outstanding carry" (!outstanding = []);
  check "hold events are consistent" (hold_violations () = []);
  (* The same stale list recorded once the restart settled: the settled
     carry still covers the lists read before it. *)
  let late_unexempt = window ~after_settle:(false, false) ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a stale list after the settlement, not exempt: the carried entry is pruned" (late_unexempt.after = Ok "proj-claude");
  let late = window ~after_settle:(false, true) ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a stale list after the settlement: the conversation stays held" (late.after = running);
  check "a stale list after the settlement: the settled carry is retained" (List.length !settled = 1);
  let late_lost = window ~after_settle:(false, true) ~carry:true ~listed:w_after_stop ~start_reply:lost () in
  check "a stale list after a lost start reply: the conversation stays held" (late_lost.after = running);
  (* A list read after the carry prunes the carried entry as Python prunes
     any entry, and the wiring forgets the carry. *)
  let fresh = window ~after_settle:(true, true) ~carry:true ~listed:w_after_stop ~start_reply:acknowledged () in
  check "a list read after the carry without the session prunes the carried entry"
    (not (List.exists (fun (e : I.entry) -> e.session.created = Some new_created) (!registry).entries)
    && fresh.after = Ok "proj-claude");
  check "a pruned settled carry is no longer retained" (!settled = []);
  (* A full registry: the carry is refused, nothing is evicted and nothing
     is started. *)
  carry_enabled := true;
  wall := 1_000.;
  outstanding := [];
  settled := [];
  nonce_only := false;
  let other i =
    {
      I.Claim.session = { name = Printf.sprintf "s%d" i; created = Some (float_of_int (300 + i)); nonce = None };
      agent = "claude";
      id = Printf.sprintf "%08d-2222-3333-4444-555555555555" i;
      source = I.Chosen;
      evidence = "launch:session_id";
      agent_started = None;
      holds_open = false;
    }
  in
  let full =
    List.fold_left (fun r i -> I.merge ~formats:RS.formats r (other i) ~now:500.) (initial ()) (List.init (I.max_entries - 1) succ)
  in
  registry := full;
  reset (`Assoc []);
  host_script := [ reply (`Assoc [ ("ok", `Bool true); ("created", `Float new_created) ]) ];
  let stopped = R.stop_agent ~source ~known_agent:"claude" () in
  check "a full registry: the registry is full" (List.length full.entries = I.max_entries);
  check "a full registry: the restart is not started" (Result.is_error stopped && not (List.mem (`String "start_if") (host_ops ())));
  check "a full registry: no entry is evicted, none added" (!registry = full);
  check "a full registry: hold events are consistent" (hold_violations () = []);
  Printf.printf "holder window: %d checks failed\n" !failures;
  if !failures > 0 then exit 1
