(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Replays the vectors that tests/lifecycle-vectors.test.ts produces with the Python modules. *)

module I = Mesh_identity
module R = Respawn_snapshot
module O = Organize_core
module M = Management_ledger
module A = Account_context
module U = Yojson.Safe.Util

type json = Yojson.Safe.t

let vector name = Yojson.Safe.from_file (Filename.concat "vectors" name)
let member = U.member
let list j = match j with `List l -> l | `Null -> [] | _ -> failwith "list expected"
let string j = match j with `String s -> s | _ -> failwith "string expected"
let float j = U.to_number j

(* Equal JSON values whatever the key order, numbers by exact value: [1] and
   [1.0] are the same, [9007199254740993] and [9007199254740992] are not. *)
let rec same_json (a : json) (b : json) =
  match (a, b) with
  | (`Int _ | `Intlit _ | `Float _), (`Int _ | `Intlit _ | `Float _) -> Lifecycle_py.equal a b
  | `Assoc xs, `Assoc ys ->
      let sort l = List.sort (fun (k, _) (k', _) -> String.compare k k') l in
      let xs = sort xs and ys = sort ys in
      List.length xs = List.length ys && List.for_all2 (fun (k, v) (k', v') -> String.equal k k' && same_json v v') xs ys
  | `List xs, `List ys -> List.length xs = List.length ys && List.for_all2 same_json xs ys
  | _ -> a = b

let same ?(what = "") (expected : json) (actual : json) =
  if not (same_json expected actual) then
    Alcotest.failf "%s\nexpected %s\nactual   %s" what (Yojson.Safe.to_string expected) (Yojson.Safe.to_string actual)

(* A file's content: compared as JSON when both parse, else as text. *)
let same_file ?(what = "") (expected : json) (actual : string option) =
  match (expected, actual) with
  | `Null, None -> ()
  | `String e, Some a -> (
      match (Lifecycle_py.decode e, Lifecycle_py.decode a) with
      | Some x, Some y -> same ~what x y
      | _ -> Alcotest.(check string) what e a)
  | _ -> Alcotest.failf "%s: file presence differs" what

let opt f = function Some v -> f v | None -> `Null

(* ------------------------------------------------------------------ clean *)

let test_clean () =
  List.iter
    (fun c -> Alcotest.(check string) (string (member "text" c)) (string (member "out" c)) (Lifecycle_text.clean (string (member "text" c))))
    (list (vector "clean.json"))

(* --------------------------------------------------------- respawn entries *)

let test_entries () =
  let v = vector "respawn-entries.json" in
  let input = member "input" v and output = member "output" v in
  List.iter2
    (fun raw exp -> same ~what:(Yojson.Safe.to_string raw) exp (opt R.entry_to_json (R.valid_entry raw)))
    (list (member "entries" input)) (list (member "valid" output));
  List.iter2
    (fun raw exp -> same ~what:(Yojson.Safe.to_string raw) exp (opt R.entry_to_json (R.entry_of raw)))
    (list (member "sessions" input)) (list (member "entry_of" output));
  let offers = List.filter_map R.valid_entry (list (member "offers" input)) in
  let mismatches = ref (list (member "mismatch" output)) in
  List.iter2
    (fun raw exp ->
      match R.parse_expected raw with
      | Ok x ->
          same ~what:(Yojson.Safe.to_string raw) exp (`Assoc [ ("ok", R.expected_to_json x) ]);
          let m = List.hd !mismatches in
          mismatches := List.tl !mismatches;
          same m (`List (List.map (fun o -> `List (List.map (fun k -> `String k) (R.offer_mismatch o x))) offers))
      | Error e -> same ~what:(Yojson.Safe.to_string raw) exp (`Assoc [ ("error", `String (R.expected_error_message e)) ]))
    (list (member "expected" input)) (list (member "expected" output))

(* ---------------------------------------------------------- respawn record *)

let usable (e : R.entry) = not (String.starts_with ~prefix:"/gone" e.cwd)
let reason = function Some `Contested -> `String "contested" | Some `Unknown -> `String "unknown" | None -> `Null
let pairs j = List.map (function `List [ a; b ] -> (a, b) | _ -> failwith "pair") (list j)

let nonces j =
  List.map (function `List [ `List [ a; b ]; `String n ] -> ((a, b), n) | _ -> failwith "nonce") (list j)

let registry_read text =
  match text with
  | None -> R.Registry_update.Missing
  | Some t ->
      let registry, writable, dropped = R.Registry_update.decode t in
      R.Registry_update.Read { registry; writable; dropped }

(* identities (): the registry on disk, or what the migration would start from. *)
let registry_of file snapshot ~now =
  match registry_read file with
  | R.Registry_update.Missing -> R.migrated_identities snapshot ~now
  | R.Registry_update.Read { registry; _ } -> registry

(* Every write of the in-memory files below fails while this is set (Python's atomic_write raising). *)
let failing = ref false

(* update_identities against an in-memory file: the registry it holds after the change (on a failed
   write, the one it held before). *)
let update_registry file ~migrated change =
  match R.Registry_update.decide (registry_read !file) ~migrated change with
  | R.Registry_update.Keep r | R.Registry_update.Refuse_newer r -> r
  | R.Registry_update.Write { before; after } ->
      if !failing then before
      else (
        file := Some (Yojson.Safe.to_string (I.to_json after));
        after)

let test_initial_prompt_snapshot () =
  let prompt = String.make 8191 'x' ^ "\n" in
  let check kind startup =
    let options = [ kind; "--model"; "chosen" ] in
    let row proof =
      `Assoc
        [
          ("name", `String "prompt-session"); ("cwd", `String "/workspace"); ("created", `Float 42.);
          ("startup_arguments_digest", `String proof);
          ( "agent",
            `Assoc
              [
                ("type", `String kind); ("session_id", `String "conversation-id");
                ("argv", `List (List.map (fun argument -> `String argument) (options @ startup)));
              ] );
        ]
    in
    let entry = Option.get (R.entry_of (row (Startup_arguments.digest startup))) in
    let agent = Option.get entry.agent in
    Alcotest.(check (list string)) "saved argv keeps launch options only" options agent.argv;
    Alcotest.(check (option string)) "conversation preserved" (Some "conversation-id") (Option.map (fun (id : R.Sid.t) -> (id :> string)) agent.session_id);
    Alcotest.(check bool) "unverified arguments cannot bypass the bound" true
      (R.entry_of (row (Startup_arguments.digest [ "different" ])) = None)
  in
  check "codex" [ "--"; prompt ];
  check "opencode" [ "--prompt=" ^ prompt ]

let source_of file = match file with None -> `Missing | Some t -> `Text t

module Mem_snapshot = struct
  type t = string option ref

  let with_lock _ f = f ()
  let read t = match !t with None -> `Missing | Some s -> `Text s

  let write_best_effort t s =
    if !failing then false
    else (
      t := Some s;
      true)

  let write_required t s =
    if !failing then Error "refused"
    else (
      t := Some s;
      Ok ())
end

module Snap = R.Make (Mem_snapshot)

let test_record () =
  let v = vector "respawn-record.json" in
  List.iteri
    (fun ci (case, expected) ->
      let file = ref (match member "initial" case with `Null -> None | j -> Some (Yojson.Safe.to_string j)) in
      let registry_file = ref None in
      List.iteri
        (fun si (step, exp) ->
          let what k = Printf.sprintf "case %d step %d %s" ci si k in
          let mesh = list (member "mesh" step) and now = float (member "now" step) in
          let seen = match member "seen" step with `Null -> None | s -> Some (pairs s) in
          let nonces = nonces (member "nonces" step) in
          failing := member "fail" step = `Bool true;
          let old = Snap.current file in
          let restorable, durable =
            if member "unlisted" step = `Bool true then (
              let _, durable = Snap.record file R.No_answer ~now in
              ([], durable))
            else
              let next, durable = Snap.record file (R.Answered { mesh; seen; host = member "host" step }) ~now in
              let seen = match seen with Some s -> s | None -> List.map (fun s -> (member "name" s, member "created" s)) mesh in
              let _listed, change = R.record_change ~carried:[] ~mesh ~nonces ~seen ~after:next ~now ~read_at:now in
              let registry = update_registry registry_file ~migrated:(fun () -> R.migrated_identities old ~now) change in
              (R.public ~usable registry next.lost, durable)
          in
          failing := false;
          same ~what:(what "restorable") (member "restorable" exp) (`List restorable);
          same ~what:(what "durable") (member "durable" exp) (`Bool durable);
          same_file ~what:(what "file") (member "file" exp) !file;
          same_file ~what:(what "registry") (member "registry" exp) !registry_file;
          let s = Snap.current file in
          same ~what:(what "management_lost") (member "management_lost" exp) (`List (R.management_lost s ~now));
          same ~what:(what "provisional") (member "provisional" exp)
            (`List (List.map (fun ((n, c), v) -> `List [ `String n; c; v ]) (R.provisional s)));
          same ~what:(what "mail_offers") (member "mail_offers" exp)
            (opt (fun l -> `List l) (R.mail_offers (source_of !file) ~now));
          same ~what:(what "by_rank") (member "by_rank" exp)
            (`List (List.map (fun n -> `String n) (R.by_rank s [ "a"; "b"; "c"; "z" ])));
          same ~what:(what "legacy") (member "legacy" exp) (`List (R.legacy_rebind_offers ~usable (registry_of !registry_file s ~now) s));
          same ~what:(what "lost_entry") (member "lost_entry" exp) (opt R.entry_to_json (R.lost_entry ~usable s "a")))
        (List.combine (list (member "steps" case)) (list expected)))
    (List.combine (list (member "input" v)) (list (member "output" v)))

(* --------------------------------------------------------- respawn restore *)

let test_watch_offers () =
  let now = 15. *. 86400. in
  let entry name lost_at =
    `Assoc [ ("name", `String name); ("cwd", `String "/"); ("created", `Int 1);
      ("lost_at", lost_at); ("agent", `Assoc [("type", `String "codex");
        ("session_id", `Null); ("argv", `List [])]) ] in
  let source = `Text (Yojson.Safe.to_string (`Assoc [
    ("live", `List [entry "live" `Null]);
    ("lost", `List [entry "recent" (`Float (now -. 86400.));
      entry "old" (`Float (now -. 2. *. 86400.)); entry "expired" (`Float 0.)]) ])) in
  let names = Option.map (List.map (fun offer -> string (member "id" offer))) in
  Alcotest.(check (option (list string))) "mail retains its one-day window"
    (Some ["live"; "recent"]) (names (R.mail_offers source ~now));
  Alcotest.(check (option (list string))) "watches retain every persisted offer until removal"
    (Some ["live"; "recent"; "old"; "expired"]) (names (R.watch_offers source ~now));
  Alcotest.(check (option (list string))) "unreadable snapshot prevents pruning"
    None (names (R.watch_offers `Unreadable ~now));
  Alcotest.(check (option (list string))) "missing snapshot has no recovery offers"
    (Some []) (names (R.watch_offers `Missing ~now));
  let nonce = String.make 32 'a' in
  let old = match entry "old" (`Float 0.) with
    | `Assoc fields -> `Assoc (("restoring", `Assoc [("nonce", `String nonce); ("created", `Int 2)]) :: fields)
    | _ -> assert false in
  let snapshot = `Text (Yojson.Safe.to_string (`Assoc [("lost", `List [old])])) in
  let intents = `Text (Yojson.Safe.to_string (`List [`Assoc [
    ("name", `String "old"); ("created", `Int 1); ("restoring", `Assoc [
      ("nonce", `String nonce); ("created", `Int 2); ("target_name", `String "renamed");
      ("ordinary_resumed", `Bool true)])]])) in
  let offers = Option.get (R.watch_offers ~intents snapshot ~now) in
  Alcotest.(check bool) "bound target kept after an older writer strips its name" true
    (List.mem (`Assoc [("id", `String "renamed"); ("created", `Int 2); ("agent", `String "codex")]) offers);
  Alcotest.(check bool) "unknown bound target prevents pruning" true
    (R.watch_offers snapshot ~now = None);
  let conflicting = match old with
    | `Assoc fields -> `Assoc (("restoring", `Assoc [("nonce", `String nonce); ("created", `Int 2);
        ("target_name", `String "other")]) :: List.remove_assoc "restoring" fields)
    | _ -> assert false in
  let conflict_snapshot = `Text (Yojson.Safe.to_string (`Assoc [("lost", `List [conflicting])])) in
  Alcotest.(check bool) "conflicting bound names prevent pruning" true
    (R.watch_offers ~intents conflict_snapshot ~now = None);
  Alcotest.(check bool) "no target from a different nonce" true
    (let wrong = `Text (Yojson.Safe.to_string (`List [`Assoc [
         ("name", `String "old"); ("created", `Int 1); ("restoring", `Assoc [
           ("nonce", `String (String.make 32 'b')); ("created", `Int 2);
           ("target_name", `String "renamed"); ("ordinary_resumed", `Bool true)])]])) in
     match R.watch_offers ~intents:wrong snapshot ~now with
     | None -> true | Some rows -> not (List.mem (`Assoc [("id", `String "renamed"); ("created", `Int 2); ("agent", `String "codex")]) rows))

let test_restore () =
  let v = vector "respawn-restore.json" in
  List.iteri
    (fun ci (case, expected) ->
      let file = ref (Some (Yojson.Safe.to_string (member "initial" case))) in
      let registry_file = ref (match member "registry" case with `Null -> None | r -> Some (Yojson.Safe.to_string r)) in
      let now = 5000.0 in
      let initial = R.load (Mem_snapshot.read file) in
      let intents = Hashtbl.create 4 in
      let find name created =
        let s = Snap.current file in
        let pick (st : R.state) =
          List.find_opt (fun (e : R.entry) -> (e.name :> string) = name && Lifecycle_py.equal e.created created) st.lost
        in
        match pick s with Some e -> e | None -> Option.get (pick initial)
      in
      List.iteri
        (fun oi (op, exp) ->
          let what = Printf.sprintf "case %d op %d" ci oi in
          let result r =
            match r with Ok () -> "ok" | Error `No_such_offer -> "lookup" | Error (`Write_failed _) -> "oserror"
          in
          failing := member "fail" op = `Bool true;
          let res =
            match string (member "op" op) with
            | "begin" -> (
                let name = string (member "name" op) and created = member "created" op in
                match R.Restore.classify (find name created) with
                | R.Restore.Unmarked offer ->
                    let nonce = Option.get (R.Nonce.of_string (string (member "nonce" op))) in
                    result
                      (Result.map (fun intent -> Hashtbl.replace intents name intent) (Snap.begin_restoring file offer nonce))
                | _ -> Alcotest.failf "%s: begin on a marked offer" what)
            | "bind" -> (
                let name = string (member "name" op) and created = member "created" op in
                let intent =
                  match R.Restore.classify (find name created) with
                  | R.Restore.Intent offer -> offer
                  | _ -> Hashtbl.find intents name
                in
                Alcotest.(check string) (what ^ " nonce") (string (member "nonce" op)) (R.Restore.intent_nonce intent :> string);
                result (Result.map ignore (Snap.bind_restoring file intent ~created:(member "session_created" op))))
            | "clear" -> (
                let name = string (member "name" op) and created = member "created" op in
                match R.Restore.classify (find name created) with
                | R.Restore.Intent offer -> result (Snap.withdraw_restoring file offer)
                | _ -> result (Snap.withdraw_restoring file (Hashtbl.find intents name)))
            | "drop" ->
                result
                  (Snap.drop_lost file (List.map string (list (member "names" op))) ~required:(U.to_bool (member "required" op)))
            | "forget" ->
                Snap.forget_live file (string (member "name" op))
                  (match member "created" op with `Null -> None | c -> Some c);
                "ok"
            | "rename" ->
                result
                  (Result.map_error
                     (fun e -> `Write_failed e)
                     (Snap.rename_folder file ~old_name:(string (member "old" op)) ~new_name:(string (member "new" op))))
            | "rebind" -> (
                let x = Result.get_ok (R.parse_expected (member "expected" op)) in
                match R.lost_entry ~usable (Snap.current file) (x.e_name :> string) with
                | None -> "lookup"
                | Some original -> (
                    let account = Option.get (R.Account.of_string (string (member "account" op))) in
                    let revision = Option.get (R.Revision.of_string (string (member "revision" op))) in
                    match Snap.rebind_offer file ~usable (registry_of !registry_file (Snap.current file) ~now) x ~original account revision with
                    | Ok () -> "ok"
                    | Error `Offer_changed -> "lookup"
                    | Error (`Write_failed _) -> "oserror"))
            | other -> Alcotest.failf "unknown op %s" other
          in
          failing := false;
          Alcotest.(check string) what (string (member "result" exp)) res;
          same_file ~what (member "file" exp) !file;
          same ~what:(what ^ " legacy") (member "legacy" exp)
            (`List
              (let s = Snap.current file in
               R.legacy_rebind_offers ~usable (registry_of !registry_file s ~now) s)))
        (List.combine (list (member "ops" case)) (list expected)))
    (List.combine (list (member "input" v)) (list (member "output" v)))

(* ---------------------------------------------------------- respawn claims *)

let test_claims () =
  let v = vector "respawn-claims.json" in
  List.iteri
    (fun ci (case, expected) ->
      let file = Some (Yojson.Safe.to_string (member "snapshot" case)) in
      let snapshot = R.load (source_of file) in
      let registry_file = ref None in
      List.iteri
        (fun si (claim, exp) ->
          let what = Printf.sprintf "case %d claim %d" ci si in
          let now = float (member "now" claim) in
          let input =
            {
              R.c_session = member "session" claim;
              c_agent = string (member "agent" claim);
              c_id = string (member "id" claim);
              c_source = string (member "source" claim);
              c_evidence = string (member "evidence" claim);
            }
          in
          let live =
            match member "live" claim with
            | `Null -> None
            | l -> Some (List.filter_map I.incarnation_of_json (list l))
          in
          let fill_only = match member "fill_only" claim with `Bool b -> b | _ -> false in
          let state =
            match R.claim_change input ~live ~listed:live ~read_at:None ~fill_only ~now with
            | None -> None
            | Some change ->
                let held = ref false in
                let after =
                  update_registry registry_file
                    ~migrated:(fun () -> R.migrated_identities snapshot ~now)
                    (fun r ->
                      let r, h = change r in
                      held := h;
                      r)
                in
                R.claim_outcome input ~held:!held after
          in
          let state_json =
            match state with
            | None -> `Null
            | Some `Held -> `String "held"
            | Some `Active -> `String "active"
            | Some `Contested -> `String "contested"
          in
          same ~what:(what ^ " state") (member "state" exp) state_json;
          same_file ~what:(what ^ " registry") (member "registry" exp) !registry_file;
          let registry =
            match registry_read !registry_file with
            | R.Registry_update.Missing -> R.migrated_identities snapshot ~now
            | R.Registry_update.Read { registry; _ } -> registry
          in
          same ~what:(what ^ " resolved") (member "resolved" exp)
            (`List
              (List.map
                 (fun e ->
                   let e, r = R.resolved_identity registry e in
                   `List [ R.entry_to_json e; reason r ])
                 snapshot.lost)))
        (List.combine (list (member "claims" case)) (list expected)))
    (List.combine (list (member "input" v)) (list (member "output" v)))

(* ------------------------------------------------ the window of an in-place restart *)

(* respawn-holder-window.json: a launch claim of another session between the
   stop of an in-place restart and its start. Replayed twice: as server.py
   runs it (no carry: every answer and the registry file as Python's), then
   with the holder carried to the new created (Holder_carry, the deliberate
   divergence): [held] wherever Python answered [active] to a launch of the
   carried conversation, Python's answer otherwise. *)
let test_holder_window () =
  let v = vector "respawn-holder-window.json" in
  let empty_snapshot = R.load `Missing in
  let carried_to_held = ref 0 in
  List.iteri
    (fun ci (case, expected) ->
      let what = Printf.sprintf "window case %d" ci in
      let state_json = function
        | None -> `Null
        | Some `Held -> `String "held"
        | Some `Active -> `String "active"
        | Some `Contested -> `String "contested"
      in
      let run ~carry =
        let file = ref None in
        let claim claim =
          let now = float (member "now" claim) in
          let input =
            {
              R.c_session = member "session" claim;
              c_agent = string (member "agent" claim);
              c_id = string (member "id" claim);
              c_source = string (member "source" claim);
              c_evidence = string (member "evidence" claim);
            }
          in
          let live = Some (List.filter_map I.incarnation_of_json (list (member "live" claim))) in
          match R.claim_change input ~live ~listed:live ~read_at:None ~fill_only:false ~now with
          | None -> None
          | Some change ->
              let held = ref false in
              let after =
                update_registry file
                  ~migrated:(fun () -> R.migrated_identities empty_snapshot ~now)
                  (fun r ->
                    let r, h = change r in
                    held := h;
                    r)
              in
              R.claim_outcome input ~held:!held after
        in
        let before = List.map claim (list (member "before" case)) in
        let carried = ref None in
        if carry then (
          let stop = member "stop" case in
          let stopped = Option.get (I.incarnation_of_json (member "session" stop)) in
          let window = member "window" case in
          ignore
            (update_registry file
               ~migrated:(fun () -> R.migrated_identities empty_snapshot ~now:0.)
               (fun r ->
                 let r, c =
                   match R.Holder_carry.carry r ~stopped ~created:(float (member "created" stop)) ~now:(float (member "now" window) -. 1.) with
                   | Ok carried -> carried
                   | Error Registry_full -> Alcotest.fail (what ^ " registry full")
                 in
                 carried := c;
                 r)));
        let window = claim (member "window" case) in
        (before, window, !file, !carried)
      in
      (* as server.py *)
      let before, window, file, _ = run ~carry:false in
      same ~what:(what ^ " before") (member "before" expected) (`List (List.map state_json before));
      same ~what:(what ^ " window") (member "window" expected) (state_json window);
      same_file ~what:(what ^ " registry") (member "registry" expected) file;
      (* with the holder carried across the stop *)
      let _, window, file, _ = run ~carry:true in
      (* The oracle comes from the case alone: before the stop [w] holds the
         conversation (every case), the launch claims it, and its host list
         names [w] at the created the stop answered, with or without the
         nonce. *)
      let w = member "window" case in
      let stop = member "stop" case in
      let w_listed_after_stop =
        List.exists
          (fun l -> member "name" l = member "name" (member "session" stop) && member "created" l = member "created" stop)
          (list (member "live" w))
      in
      let carried_conversation =
        w_listed_after_stop && string (member "agent" w) = "claude" && string (member "id" w) = "11111111-2222-3333-4444-555555555555"
      in
      (* the registry file with the carried entry reads back as written *)
      (match file with
      | None -> ()
      | Some text ->
          let reread, _ = I.of_json ~formats:R.formats (Yojson.Safe.from_string text) in
          Alcotest.(check bool) (what ^ " carried registry reads back") true
            (Yojson.Safe.equal (Yojson.Safe.from_string text) (I.to_json reread)));
      let python = member "window" expected in
      let divergent = carried_conversation && python = `String "active" in
      if divergent then incr carried_to_held;
      same ~what:(what ^ " window, holder carried")
        (if carried_conversation then `String "held" else python)
        (state_json window))
    (List.combine (list (member "input" v)) (list (member "output" v)));
  (* the window is reproduced: Python answers active where the carried holder refuses *)
  Alcotest.(check bool) "some launches in the window are held only with the carry" true (!carried_to_held > 0)

(* A carry never takes the registry past [max_entries]: a read keeps the
   first [max_entries] items of the file, so a 401st entry would cost the
   last one, here another session's live holder. *)
let test_holder_capacity () =
  let claim i name =
    {
      I.Claim.session = { name; created = Some (float_of_int (100 + i)); nonce = None };
      agent = "claude";
      id = Printf.sprintf "%08d-2222-3333-4444-555555555555" i;
      source = I.Chosen;
      evidence = "launch:session_id";
      agent_started = None;
      holds_open = false;
    }
  in
  let filled n =
    List.fold_left
      (fun r i -> I.merge ~formats:R.formats r (claim i (if i = 0 then "w" else Printf.sprintf "s%d" i)) ~now:500.)
      I.empty
      (List.init n Fun.id)
  in
  let stopped = { I.name = "w"; created = Some 100.; nonce = None } in
  let reads_back r = fst (I.of_json ~formats:R.formats (Yojson.Safe.from_string (Yojson.Safe.to_string (I.to_json r)))) in
  let full = filled I.max_entries in
  Alcotest.(check int) "the registry is full" I.max_entries (List.length full.entries);
  (match R.Holder_carry.carry full ~stopped ~created:900. ~now:600. with
  | Error Registry_full -> ()
  | Ok (r, _) ->
      Alcotest.(check bool) "the last holder survives a read of the carried registry" true
        (List.exists (fun (e : I.entry) -> e.session.name = Printf.sprintf "s%d" (I.max_entries - 1)) (reads_back r).entries);
      Alcotest.fail "a carry into a full registry is refused");
  let room = filled (I.max_entries - 1) in
  match R.Holder_carry.carry room ~stopped ~created:900. ~now:600. with
  | Error Registry_full -> Alcotest.fail "a carry with room is refused"
  | Ok (r, carried) ->
      Alcotest.(check bool) "a carry with room is made" true (Option.is_some carried);
      Alcotest.(check int) "the carried registry is full" I.max_entries (List.length r.entries);
      Alcotest.(check bool) "it reads back whole" true (reads_back r = r)

(* ---------------------------------------------------------------- organize *)

module Mem_mesh = struct
  type t = { mutable file : string option; mutable aside : int }

  let with_lock _ f = f ()
  let read t = match t.file with None -> `Missing | Some s -> `Text s

  let set_aside t ~now:_ =
    if t.file <> None then (
      t.file <- None;
      t.aside <- t.aside + 1)

  let write t s =
    t.file <- Some s;
    Ok ()
end

let clock = ref 0.

module Clock = struct
  let now () = !clock
end

module Org = O.Make (Mem_mesh) (Clock)

let test_organize () =
  let v = vector "organize.json" in
  List.iteri
    (fun ci (case, expected) ->
      let store = { Mem_mesh.file = (match member "initial" case with `String s -> Some s | _ -> None); aside = 0 } in
      List.iteri
        (fun si (step, exp) ->
          let what = Printf.sprintf "case %d step %d" ci si in
          clock := float (member "now" step);
          let live = List.map (function `List [ `String n; c ] -> (n, c) | _ -> failwith "live") (list (member "sessions" step)) in
          let result, events =
            match string (member "kind" step) with
            | "apply" -> (
                match Org.apply store (member "body" step) live with
                | Ok (view, event) ->
                    let events =
                      match event with
                      | None -> []
                      | Some e ->
                          [
                            `Assoc
                              [
                                ("op", `String "rename");
                                ("name", `String e.r_name);
                                ("created", e.r_created);
                                ("old", e.r_old);
                                ("new", `String e.r_new);
                              ];
                          ]
                    in
                    (`Assoc [ ("ok", O.view_to_json view) ], events)
                | Error (`Refused e) -> (`Assoc [ ("error", `String (O.error_message e)) ], [])
                | Error (`Write_failed e | `View_failed (_, e)) -> Alcotest.failf "%s: write failed %s" what e)
            | "view" -> (
                let read_at = match member "read_at" step with `Null -> None | r -> Some (float r) in
                match Org.view store ~prune:(U.to_bool (member "prune" step)) ?read_at live with
                | Ok view -> (`Assoc [ ("ok", O.view_to_json view) ], [])
                | Error e -> Alcotest.failf "%s: %s" what e)
            | "carry" ->
                let pair j = match j with `List [ `String n; c ] -> (n, c) | _ -> failwith "pair" in
                ignore (Org.carry store ~source:(pair (member "source" step)) ~target:(pair (member "target" step)) ~saved:(member "saved" step));
                (`Assoc [ ("ok", `Null) ], [])
            | _ ->
                ( `Assoc
                    [
                      ( "ok",
                        opt O.arrangement_to_json
                          (Org.arrangement store ~name:(string (member "name" step)) ~created:(member "created" step)) );
                    ],
                  [] )
          in
          let strip = function `Assoc l -> `Assoc (List.filter (fun (k, _) -> k = "ok" || k = "error") l) | j -> j in
          same ~what (strip exp) result;
          same ~what:(what ^ " events") (member "events" exp) (`List events);
          same_file ~what:(what ^ " file") (member "file" exp) store.file;
          Alcotest.(check int) (what ^ " aside") (U.to_int (member "aside" exp)) store.aside)
        (List.combine (list (member "steps" case)) (list expected)))
    (List.combine (list (member "input" v)) (list (member "output" v)))

(* -------------------------------------------------------------- management *)

module Mem_ledger = struct
  type t = { mutable file : string option; mutable fail : bool }

  let with_lock _ f = f ()

  let read t = t.file

  let write t s =
    if t.fail then Error "refused"
    else (
      t.file <- Some s;
      Ok ())
end

module Ledger = M.Make (Mem_ledger)

let test_management () =
  let v = vector "management.json" in
  List.iteri
    (fun ci (case, expected) ->
      let store = { Mem_ledger.file = (match member "initial" case with `String s -> Some s | _ -> None); fail = false } in
      let ledger = Ledger.create store in
      List.iteri
        (fun si (step, exp) ->
          let what = Printf.sprintf "case %d step %d" ci si in
          store.fail <- (match member "fail" step with `Bool b -> b | _ -> false);
          let now = float (member "now" step) and recovery = member "recovery" step in
          let projection =
            if U.to_bool (member "listed" step) then
              let order = match member "order" step with `Null -> None | o -> Some (float o) in
              Ledger.snapshot ledger
                (M.Listed { mesh = list (member "mesh" step); external_ = list (member "external" step); order })
                ~recovery ~now
            else Ledger.snapshot ledger M.Unavailable ~recovery ~now
          in
          same ~what (member "result" exp) (M.projection_to_json projection);
          same_file ~what:(what ^ " file") (member "file" exp) store.file)
        (List.combine (list (member "steps" case)) (list expected)))
    (List.combine (list (member "input" v)) (list (member "output" v)))

(* ----------------------------------------------------------- accountswitch *)

let error_or f = function Ok v -> `Assoc [ ("ok", f v) ] | Error e -> `Assoc [ ("error", `String (A.unbound_message e)) ]
let context_json (c : A.context) =
  [ ("root", `String c.root); ("context_revision", `String c.context_revision) ]
  @ Option.fold ~none:[] ~some:(fun home -> [ ("claude_home", `String home) ]) c.claude_home
let binding_json (b : A.binding) = [ ("process_pid", `Int b.pid); ("process_start", `String b.process_start) ]

let replace ~sub ~by s =
  let n = String.length sub in
  let b = Buffer.create (String.length s) in
  let i = ref 0 in
  while !i < String.length s do
    if !i + n <= String.length s && String.sub s !i n = sub then (
      Buffer.add_string b by;
      i := !i + n)
    else (
      Buffer.add_char b s.[!i];
      incr i)
  done;
  Buffer.contents b

(* An in-memory procfs and file system: every path a test names, all owned by this user. *)
module Fake = struct
  let files : (string, string) Hashtbl.t = Hashtbl.create 16
  let dirs : (string, unit) Hashtbl.t = Hashtbl.create 16

  let rec add_dir d =
    if d <> "" && d <> "/" && not (Hashtbl.mem dirs d) then (
      Hashtbl.replace dirs d ();
      add_dir (Filename.dirname d))

  let reset () =
    Hashtbl.reset files;
    Hashtbl.reset dirs

  let add_file p text =
    Hashtbl.replace files p text;
    add_dir (Filename.dirname p)
end

module Proc = struct
  let euid () = 1000

  let stat p =
    if Hashtbl.mem Fake.dirs p then Ok { A.uid = 1000; dev = 1; ino = Hashtbl.hash p; is_dir = true }
    else if Hashtbl.mem Fake.files p then Ok { A.uid = 1000; dev = 1; ino = Hashtbl.hash p; is_dir = false }
    else Error A.Not_found

  let read p ~max =
    match Hashtbl.find_opt Fake.files p with
    | Some t -> Ok (if String.length t > max then String.sub t 0 max else t)
    | None -> if Hashtbl.mem Fake.dirs p then Error A.Other else Error A.Not_found

  let list_dir d =
    if not (Hashtbl.mem Fake.dirs d) then Error A.Not_found
    else
      let children = Hashtbl.create 8 in
      let note p = if Filename.dirname p = d then Hashtbl.replace children (Filename.basename p) () in
      Hashtbl.iter (fun p _ -> note p) Fake.files;
      Hashtbl.iter (fun p _ -> note p) Fake.dirs;
      Ok (Hashtbl.fold (fun k () acc -> k :: acc) children [])
end

module Procfs = A.Make (Proc)

let test_accountswitch () =
  let v = vector "accountswitch.json" in
  let input = member "input" v and output = member "output" v in
  List.iter2
    (fun c exp ->
      let environ = List.map (fun (k, v) -> (k, string v)) (U.to_assoc (member "environ" c)) in
      same ~what:(Yojson.Safe.to_string c) exp
        (error_or (fun c -> `Assoc (context_json c)) (A.default_context (string (member "kind" c)) environ)))
    (list (member "default" input)) (list (member "default" output));
  List.iteri
    (fun i (case, expected) ->
      Fake.reset ();
      let base = Printf.sprintf "/scratch/tree%d" i in
      let fix s = replace ~sub:"$T" ~by:base s in
      let proc = base ^ "/proc" in
      List.iter (fun d -> Fake.add_dir (fix (string d))) (list (member "dirs" case));
      List.iter (fun (rel, text) -> Fake.add_file (proc ^ "/" ^ rel) (fix (string text))) (U.to_assoc (member "files" case));
      Fake.add_dir proc;
      List.iteri
        (fun ci (call, exp) ->
          let what = Printf.sprintf "proc case %d call %d" i ci in
          let pid = match member "pid" call with `Int p -> p | _ -> 0 in
          let actual =
            match string (member "op" call) with
            | "env" ->
                error_or
                  (fun (values, b) -> `List [ `Assoc (List.map (fun (k, v) -> (k, `String v)) values); `Assoc (binding_json b) ])
                  (Procfs.process_environment ~proc_root:proc ~pid ~selected:(List.map string (list (member "selected" call))))
            | "default" ->
                error_or
                  (fun ((c : A.context), b) ->
                    let c =
                      if String.starts_with ~prefix:"/scratch" c.root then
                        List.map (fun (k, v) -> (k, if k = "context_revision" then `String "<digest of a scratch path>" else v)) (context_json c)
                      else context_json c
                    in
                    `Assoc (c @ binding_json b))
                  (Procfs.process_default_context ~proc_root:proc ~kind:(string (member "kind" call)) ~pid)
            | "idle" ->
                `Assoc
                  [
                    ( "ok",
                      `Bool (Procfs.opencode_profiles_idle ~proc_root:proc ~roots:(List.map (fun r -> fix (string r)) (list (member "roots" call)))) );
                  ]
            | _ -> (
                match Procfs.process_environment ~proc_root:proc ~pid ~selected:[] with
                | Error e -> `Assoc [ ("error", `String (A.unbound_message e)) ]
                | Ok (_, identity) ->
                    `Assoc
                      [
                        ( "ok",
                          `Bool
                            (Procfs.opencode_resume_peer_matches ~proc_root:proc ~identity ~observed:(member "observed" call)
                               ~shell_pid:(member "shell_pid" call)
                               ~profile_environment:(List.map (fun (k, v) -> (k, string v)) (U.to_assoc (member "profile" call)))
                               ~unset:(List.map string (list (member "unset" call)))) );
                      ])
          in
          same ~what exp actual)
        (List.combine (list (member "calls" case)) (list expected)))
    (List.combine (list (member "proc" input)) (list (member "proc" output)));
  let r = vector "accountswitch-reports.json" in
  let rin = member "input" r and rout = member "output" r in
  List.iter2
    (fun wire exp ->
      same ~what:(string wire) exp
        (opt (fun (s, a) -> `List [ `String s; opt (fun a -> `String a) a ]) (A.route_report (string wire))))
    (list (member "route" rin)) (list (member "route" rout));
  List.iter2
    (fun c exp ->
      same exp
        (`Bool
          (A.resume_report_matches ~operation:(string (member "operation" c)) ~conversation:(string (member "conversation" c))
             (string (member "wire" c)))))
    (list (member "resume" rin)) (list (member "resume" rout))

(* ------------------------------------------------------------------- units *)

let entry raw = Option.get (R.valid_entry (Yojson.Safe.from_string raw))

let test_units () =
  (* Python raises KeyError on an entry without an "agent" key; the port drops the entry. *)
  Alcotest.(check bool) "no agent key" true (R.valid_entry (`Assoc [ ("name", `String "a"); ("cwd", `String "/"); ("created", `Int 1) ]) = None);
  (* An integer too large for a float is not a number (math.isfinite raises OverflowError); one beyond an OCaml
     int but within float range is. *)
  let created c = R.valid_entry (`Assoc [ ("name", `String "a"); ("cwd", `String "/"); ("created", c); ("agent", `Null) ]) in
  Alcotest.(check bool) "intlit beyond float" true (created (`Intlit ("1" ^ String.make 400 '0')) = None);
  Alcotest.(check bool) "intlit within float" true (created (`Intlit "100000000000000000000000") <> None);
  let rename = O.parse (`Assoc [
    ("op", `String "rename"); ("id", `String "a"); ("label", `String "stale");
    ("expected_created", `Int 1);
  ]) in
  Alcotest.(check bool) "stale rename incarnation refused" true
    (match rename with
    | Ok parsed -> O.apply_op O.empty [ ("a", `Int 2) ] parsed = Error O.Session_changed
    | Error _ -> false);
  Alcotest.(check bool) "invalid expected incarnation refused" true
    (match O.parse (`Assoc [
      ("op", `String "rename"); ("id", `String "a"); ("label", `String "stale");
      ("expected_created", `Bool true);
    ]) with
    | Ok parsed -> O.apply_op O.empty [ ("a", `Int 1) ] parsed = Error (O.Not_a_number "expected_created")
    | _ -> false);
  (* A rename is saved, then the final view's pruning write fails (an absent entry's carry expired between the two
     reads of the clock): Python has recorded the rename event by then, so the event comes back with the failure. *)
  let module Failing_second = struct
    include Mem_mesh

    let writes = ref 0

    let write t s =
      incr writes;
      if !writes = 1 then Mem_mesh.write t s else Error "disk full"
  end in
  let module Ticking = struct
    let calls = ref 0

    let now () =
      incr calls;
      if !calls = 1 then 1000. else 2000.
  end in
  let module Org2 = O.Make (Failing_second) (Ticking) in
  let initial =
    Printf.sprintf {|{"folders":[],"sessions":{"a":{"created":1},"ghost":{"created":5,"bound_at":%.1f}},"order":[]}|}
      (1500. -. Org2.carry_grace)
  in
  let store = { Mem_mesh.file = Some initial; aside = 0 } in
  (match Org2.apply store (`Assoc [ ("op", `String "rename"); ("id", `String "a"); ("label", `String "new") ]) [ ("a", `Int 1) ] with
  | Error (`View_failed (Some ev, _)) -> Alcotest.(check string) "event kept" "new" ev.r_new
  | _ -> Alcotest.fail "the saved rename's event was dropped");
  Alcotest.(check bool) "rename saved" true
    (match store.file with
    | Some t -> Lifecycle_py.(get (get (get (Option.get (decode t)) "sessions") "a") "label") = `String "new"
    | None -> false);
  (* A file the writer can produce is read back whatever its size (json.loads has no bound): 64 MiB and more. *)
  let big = "\"" ^ String.make ((64 * 1024 * 1024) + 16) 'a' ^ "\"" in
  Alcotest.(check bool) "above 64 MiB" true (Lifecycle_py.decode big <> None);
  (* The restore intent: begin, bind, withdraw only along the typed path, against the file. *)
  let e = entry {|{"name":"a","cwd":"/","created":1,"agent":null,"lost_at":5}|} in
  let file = ref (Some (Yojson.Safe.to_string (`Assoc [ ("lost", `List [ R.entry_to_json e ]) ]))) in
  let nonce = Option.get (R.Nonce.of_string (String.make 32 'a')) in
  (match R.Restore.classify e with
  | R.Restore.Unmarked offer -> (
      match Snap.begin_restoring file offer nonce with
      | Ok intent -> (
          match Snap.bind_restoring file intent ~created:(`Int 9) with
          | Ok bound -> Alcotest.(check string) "nonce kept" (String.make 32 'a') (R.Restore.bound_nonce bound :> string)
          | Error _ -> Alcotest.fail "bind")
      | Error _ -> Alcotest.fail "begin")
  | _ -> Alcotest.fail "unmarked");
  (* The listed session a bound marker designates must carry the birth date too. *)
  let s = R.load (Mem_snapshot.read file) in
  let bound = List.hd s.lost in
  (match R.Restore.classify bound with
  | R.Restore.Bound b ->
      let listed created = [ `Assoc [ ("name", `String "a"); ("created", created); ("meta", `Assoc [ ("nonce", `String (String.make 32 'a')) ]) ] ] in
      Alcotest.(check bool) "same birth" true (R.Restore.session_of (listed (`Int 9)) (`Bound b) <> None);
      Alcotest.(check bool) "other birth" true (R.Restore.session_of (listed (`Int 8)) (`Bound b) = None)
  | _ -> Alcotest.fail "bound");
  (* A page restore keeps its marker when the session is launched under a
     different name, and a reread must retain the bound birth date. *)
  let page_file = ref (Some (Yojson.Safe.to_string (`Assoc [ ("lost", `List [ R.entry_to_json e ]) ]))) in
  (match R.Restore.classify e with
  | R.Restore.Unmarked offer -> (
      match Snap.begin_restoring ~ordinary_resumed:true page_file offer nonce with
      | Ok intent -> (
          let entry = R.Restore.entry intent in
          Alcotest.(check bool) "page intent flag" true ((Option.get entry.restoring).ordinary_resumed = Some true);
          match Snap.bind_restoring page_file intent ~created:(`Int 9) with
          | Ok _ -> ()
          | Error _ -> Alcotest.fail "page bind")
      | Error _ -> Alcotest.fail "page begin")
  | _ -> Alcotest.fail "unmarked");
  let page_entry = List.hd (R.load (Mem_snapshot.read page_file)).lost in
  Alcotest.(check bool) "page flag survives bind and reload" true ((Option.get page_entry.restoring).ordinary_resumed = Some true);
  (match R.Restore.classify page_entry with
  | R.Restore.Bound b ->
      let listed name created =
        `Assoc [ ("name", `String name); ("created", `Int created);
                 ("meta", `Assoc [ ("nonce", `String (String.make 32 'a')) ]) ]
      in
      let renamed = listed "renamed" 9 in
      let target rows = R.Restore.session_of rows (`Bound b) in
      Alcotest.(check bool) "page finds the renamed target" true (target [ renamed ] = Some renamed);
      Alcotest.(check bool) "page checks bound birth date" true (target [ listed "renamed" 8 ] = None);
      Alcotest.(check bool) "page rejects an ambiguous nonce" true (target [ renamed; listed "other" 9 ] = None)
  | _ -> Alcotest.fail "page bound");
  (* A store that refuses the required write gives no intent: nothing may be created. *)
  let module Refusing = struct
    type t = unit

    let with_lock () f = f ()
    let read () = `Text (Yojson.Safe.to_string (`Assoc [ ("lost", `List [ R.entry_to_json e ]) ]))
    let write_best_effort () _ = false
    let write_required () _ = Error "read-only"
  end in
  let module Ro = R.Make (Refusing) in
  (match R.Restore.classify e with
  | R.Restore.Unmarked offer -> (
      match Ro.begin_restoring () offer nonce with
      | Error (`Write_failed _) -> ()
      | _ -> Alcotest.fail "an intent without a durable write")
  | _ -> Alcotest.fail "unmarked");
  (match R.Restore.classify e with
  | R.Restore.Unmarked offer -> (
      match Ro.begin_restoring ~ordinary_resumed:true () offer nonce with
      | Error (`Write_failed _) -> ()
      | _ -> Alcotest.fail "a page intent without a durable write")
  | _ -> Alcotest.fail "unmarked");
  (* The registry update never replaces a newer version, and rewrites a dropped file. *)
  (match R.Registry_update.decide (registry_read (Some {|{"version":2}|})) ~migrated:(fun () -> I.empty) Fun.id with
  | R.Registry_update.Refuse_newer _ -> ()
  | _ -> Alcotest.fail "newer version replaced");
  (match R.Registry_update.decide (registry_read (Some "garbage")) ~migrated:(fun () -> I.empty) Fun.id with
  | R.Registry_update.Write _ -> ()
  | _ -> Alcotest.fail "corrupt registry kept");
  (* procfs: a process owned by another user is refused before its environment is read. *)
  let module Other = struct
    include Proc

    let stat p = Result.map (fun (s : A.stat) -> { s with uid = 0 }) (Proc.stat p)
  end in
  let module P = A.Make (Other) in
  Fake.reset ();
  Fake.add_file "/p/5/stat" "5 (x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 777 0";
  Fake.add_file "/p/5/environ" "HOME=/h";
  (match P.process_environment ~proc_root:"/p" ~pid:5 ~selected:[ "HOME" ] with
  | Error A.Different_owner -> ()
  | _ -> Alcotest.fail "another owner");
  (* Another user's OpenCode on the same store is not this user's writer (Python skips it too). *)
  Fake.add_file "/p/5/comm" "opencode\n";
  Fake.add_file "/p/5/environ" "XDG_DATA_HOME=/store";
  Fake.add_dir "/store";
  Alcotest.(check bool) "foreign writer" true (P.opencode_profiles_idle ~proc_root:"/p" ~roots:[ "/store" ]);
  Alcotest.(check bool) "own writer" false (Procfs.opencode_profiles_idle ~proc_root:"/p" ~roots:[ "/store" ]);
  Fake.add_file "/p/5/environ" "HOME=/h";
  (match Procfs.process_environment ~proc_root:"/p" ~pid:5 ~selected:[ "HOME" ] with
  | Ok ([ ("HOME", "/h") ], b) -> Alcotest.(check string) "start" "777" b.process_start
  | _ -> Alcotest.fail "own process");
  (* A management witness needs two successful lists. *)
  let st = M.initial in
  let listed mesh = M.Listed { mesh; external_ = []; order = None } in
  let d1 = M.Witness.observe st ~disk:[] (listed [ `Assoc [ ("name", `String "a"); ("created", `Int 1) ] ]) ~recovery:`Null ~now:10. in
  Alcotest.(check bool) "first list writes nothing" true (d1.write = None);
  let d2 = M.Witness.observe d1.after_write_ok ~disk:[] (listed []) ~recovery:`Null ~now:20. in
  Alcotest.(check int) "one stop" 1 (match d2.write with Some l -> List.length l | None -> 0)

(* Python's == and < between ints, floats and booleans: exact values, never the int rounded to a float. *)
let test_numbers () =
  let v = vector "numbers.json" in
  let texts = List.map string (list (member "texts" v)) in
  let values = List.map (fun t -> Option.get (Lifecycle_py.decode t)) texts in
  let label j = let t = List.nth texts j in if String.length t > 40 then String.sub t 0 40 ^ "..." else t in
  let row name i = List.nth (list (member name v)) i in
  List.iteri
    (fun i a ->
      let what = label i in
      Alcotest.(check bool) (what ^ " number") (U.to_bool (row "number" i)) (Lifecycle_py.is_number a);
      Alcotest.(check bool) (what ^ " plain") (U.to_bool (row "plain" i)) (Lifecycle_py.is_plain_number a);
      List.iteri
        (fun j b ->
          let what = what ^ " / " ^ label j in
          Alcotest.(check bool) (what ^ " ==") (U.to_bool (List.nth (list (row "eq" i)) j)) (Lifecycle_py.equal a b);
          let lt = U.to_bool (List.nth (list (row "lt" i)) j) in
          Alcotest.(check bool) (what ^ " <") lt (Lifecycle_py.gt b a);
          (* The sorts' order, over the values respawn and management accept. *)
          if Lifecycle_py.is_number a && Lifecycle_py.is_number b then
            Alcotest.(check int) (what ^ " compare_num") (if lt then -1 else if Lifecycle_py.equal a b then 0 else 1)
              (Lifecycle_py.compare_num a b))
        values)
    values

let () =
  Alcotest.run "lifecycle"
    [
      ( "python vectors",
        [
          Alcotest.test_case "python numbers" `Quick test_numbers;
          Alcotest.test_case "organize.clean" `Quick test_clean;
          Alcotest.test_case "respawn entries" `Quick test_entries;
          Alcotest.test_case "respawn record" `Quick test_record;
          Alcotest.test_case "initial prompt snapshot" `Quick test_initial_prompt_snapshot;
          Alcotest.test_case "respawn restore" `Quick test_restore;
          Alcotest.test_case "respawn claims" `Quick test_claims;
          Alcotest.test_case "respawn holder window" `Quick test_holder_window;
          Alcotest.test_case "respawn holder capacity" `Quick test_holder_capacity;
          Alcotest.test_case "organize" `Quick test_organize;
          Alcotest.test_case "management" `Quick test_management;
          Alcotest.test_case "accountswitch" `Quick test_accountswitch;
        ] );
      ("units", [ Alcotest.test_case "typed paths and refusals" `Quick test_units;
                  Alcotest.test_case "watch restore retention" `Quick test_watch_offers ]);
    ]
