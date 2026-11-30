(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_server_state
module Y = Yojson.Safe

(* --------------------------------------------------------------- helpers *)

let load name = Y.from_file (Filename.concat "vectors" name)

let member k = function
  | `Assoc l -> ( try List.assoc k l with Not_found -> `Null)
  | _ -> `Null

let list = function `List l -> l | _ -> failwith "list expected"
let str = function `String s -> s | _ -> failwith "string expected"
let int = function `Int n -> n | _ -> failwith "int expected"
let bool = function `Bool b -> b | _ -> failwith "bool expected"

let num = function
  | `Int n -> Some (float_of_int n)
  | `Float f -> Some f
  | _ -> None

(* equality of JSON values, numbers compared as numbers, objects as sets of keys *)
let rec json_equal (a : Y.t) (b : Y.t) =
  match (num a, num b) with
  | Some x, Some y -> x = y || (Float.is_nan x && Float.is_nan y)
  | _ -> (
      match (a, b) with
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all
               (fun (k, v) ->
                 match List.assoc_opt k y with
                 | Some w -> json_equal v w
                 | None -> false)
               x
      | `List x, `List y ->
          List.length x = List.length y && List.for_all2 json_equal x y
      | _ -> a = b)

(* printable form: JSON has no NaN nor infinity *)
let rec printable (j : Y.t) : Y.t =
  match j with
  | `Float f when not (Float.is_finite f) ->
      `Assoc [ ("$float", `String (Float.to_string f)) ]
  | `Assoc l -> `Assoc (List.map (fun (k, v) -> (k, printable v)) l)
  | `List l -> `List (List.map printable l)
  | j -> j

let check_json ~what expected actual =
  if not (json_equal expected actual) then
    Alcotest.failf "%s differs from Python:@.expected %s@.actual   %s" what
      (Y.to_string (printable expected))
      (Y.to_string (printable actual))

(* the "$float" and "$pairs" (an object with repeated keys) markers of the
   vectors *)
let rec special (j : Y.t) : Y.t =
  match j with
  | `Assoc [ ("$float", `String s) ] -> `Float (float_of_string s)
  | `Assoc [ ("$pairs", `List ps) ] ->
      `Assoc
        (List.map
           (function
             | `List [ `String k; v ] -> (k, special v) | _ -> failwith "$pairs")
           ps)
  | `Assoc l -> `Assoc (List.map (fun (k, v) -> (k, special v)) l)
  | `List l -> `List (List.map special l)
  | j -> j

let instant x = Option.get (Instant.of_seconds x)
let number j = Option.get (num j)

let qcheck ?(count = 300) ~name arbitrary property =
  QCheck.Test.check_exn
    ~rand:(Random.State.make [| 0x6d65; 0x7368; Hashtbl.hash name |])
    (QCheck.Test.make ~count ~name arbitrary property)

(* ---------------------------------------------------------------- notify *)

module N = Notify_watcher

let kind_of_string = function
  | "waiting" -> N.Event_waiting
  | "question" -> N.Event_question
  | "finished" -> N.Event_finished
  | k -> failwith k

let event_json (e : N.event) : Y.t =
  `Assoc
    [
      ("id", `String (N.Session_id.to_string e.id));
      ("kind", `String (N.kind_to_string e.kind));
      ("label", `String e.label);
      ("full_label", `String e.full_label);
      ("type", `String e.type_name);
      ("detail", match e.detail with Some d -> `String d | None -> `Null);
    ]

let listing j =
  match N.listing_of_yojson j with Ok l -> l | Error _ -> failwith "listing"

let notify_vectors file () =
  let v = load file in
  let input = member "input" v and expected = member "expected" v in
  List.iter2
    (fun case steps ->
      let trace = ref [] in
      ignore
        (List.fold_left2
           (fun w step expected ->
             let events, w =
               N.changes w
                 ~now:(instant (number (member "now" step)))
                 (listing (special (member "data" step)))
             in
             trace :=
               (Y.to_string step ^ " => " ^ Y.to_string expected) :: !trace;
             (try
                check_json ~what:"notify events" expected
                  (`List (List.map event_json events))
              with e ->
                List.iteri (fun i l -> if i < 6 then prerr_endline l) !trace;
                raise e);
             w)
           N.empty
           (list (member "steps" case))
           (list steps)))
    (list (member "cases" input))
    (list (member "cases" expected));
  List.iter2
    (fun c out ->
      Alcotest.(check string)
        "clip" (str out)
        (N.clip (str (member "text" c)) (int (member "n" c))))
    (list (member "clip" input))
    (list (member "clip" expected));
  List.iter2
    (fun e out ->
      let event : N.event =
        {
          id = N.Session_id.of_string (str (member "id" e));
          kind = kind_of_string (str (member "kind" e));
          label = str (member "label" e);
          full_label = str (member "full_label" e);
          type_name = str (member "type" e);
          detail =
            (match member "detail" e with `String d -> Some d | _ -> None);
        }
      in
      check_json ~what:"minimal" (member "minimal" out)
        (N.wire_to_yojson (N.minimal event));
      check_json ~what:"detailed" (member "detailed" out)
        (N.wire_to_yojson (N.detailed event)))
    (list (member "events" input))
    (list (member "wires" expected))

(* A model-based check over random listings: facts the Python docstring states. *)
let session_gen =
  QCheck.Gen.(
    let status =
      oneof_list
        [
          Some "waiting";
          Some "busy";
          Some "idle";
          Some "shell";
          Some "weird";
          None;
        ]
    in
    let id = oneof_list [ "a"; "b"; "c" ] in
    map3
      (fun id status (kind, said) ->
        let agent =
          `Assoc
            ([ ("type", `String kind) ]
            @ (match status with
              | Some s -> [ ("status", `String s) ]
              | None -> [])
            @ if said then [ ("said", `String "x") ] else [])
        in
        `Assoc [ ("id", `String id); ("agent", agent) ])
      id status
      (pair (oneof_list [ "claude"; "codex"; "other" ]) bool))

let steps_gen =
  QCheck.Gen.(
    list_size (int_range 1 40)
      (pair
         (oneof_list [ 0.; 1.; 5.; 10.; 31.; 61. ])
         (map
            (fun l ->
              (* one entry per id: a repeated id is first sight and a change in one poll (a Python quirk) *)
              List.fold_left
                (fun acc s ->
                  if List.exists (fun x -> member "id" x = member "id" s) acc
                  then acc
                  else acc @ [ s ])
                [] l)
            (list_size (int_range 0 4) session_gen))))

let test_notify_model () =
  qcheck ~name:"notify: first sight, spacing and forgetting"
    (QCheck.make
       ~print:(fun l ->
         String.concat "\n"
           (List.map
              (fun (dt, ss) ->
                string_of_float dt ^ " " ^ Y.to_string (`List ss))
              l))
       steps_gen)
    (fun steps ->
      let now = ref 1000.
      and w = ref N.empty
      and last : (string * string, float) Hashtbl.t = Hashtbl.create 8 in
      let seen = Hashtbl.create 8 in
      List.for_all
        (fun (dt, sessions) ->
          now := !now +. dt;
          let l = listing (`Assoc [ ("mesh", `List sessions) ]) in
          let events, w' = N.changes !w ~now:(instant !now) l in
          w := w';
          let ids =
            List.map (fun (s : N.session) -> N.Session_id.to_string s.id) l
          in
          let ok_events =
            List.for_all
              (fun (e : N.event) ->
                let id = N.Session_id.to_string e.id in
                let kind =
                  match e.kind with N.Event_finished -> "done" | _ -> "wait"
                in
                let spaced =
                  match Hashtbl.find_opt last (id, kind) with
                  | Some t -> !now -. t >= N.spacing
                  | None -> true
                in
                Hashtbl.replace last (id, kind) !now;
                let not_first = Hashtbl.mem seen id in
                spaced && not_first)
              events
          in
          List.iter (fun id -> Hashtbl.replace seen id ()) ids;
          (* ids absent from a listing are first sight again *)
          Hashtbl.filter_map_inplace
            (fun id () -> if List.mem id ids then Some () else None)
            seen;
          Hashtbl.filter_map_inplace
            (fun (id, _) t -> if List.mem id ids then Some t else None)
            last;
          let forgotten =
            List.for_all
              (fun t -> List.mem (N.Session_id.to_string t) ids)
              (N.tracked !w)
          in
          ok_events && forgotten)
        steps)

let test_notify_quirks () =
  let session status =
    `Assoc
      [
        ("id", `String "s");
        ( "agent",
          `Assoc [ ("status", `String status); ("type", `String "claude") ] );
      ]
  in
  let run w t status =
    N.changes w ~now:(instant t)
      (listing (`Assoc [ ("mesh", `List [ session status ]) ]))
  in
  (* a status "?" is first sight again: Python stores "?" for "never seen" *)
  let _, w = run N.empty 0. "?" in
  let events, _ = run w 1. "waiting" in
  Alcotest.(check int)
    "waiting after a '?' status is first sight: nothing announced" 0
    (List.length events);
  (* control: the same waiting after a known status is announced *)
  let _, w = run N.empty 0. "busy" in
  let events, _ = run w 1. "waiting" in
  Alcotest.(check int) "waiting after busy is announced" 1 (List.length events);
  (* an empty label falls through on a typed session as on a decoded one
     (Python's [or] chain) *)
  let typed status : N.session =
    {
      id = N.Session_id.of_string "t";
      label = Some "";
      name = Some "";
      agent =
        {
          status = Some status;
          said = None;
          waiting_for = None;
          title = Some "Build";
          name = Some "Worker";
          kind = N.Claude;
        };
    }
  in
  let _, w = N.changes N.empty ~now:(instant 0.) [ typed N.Busy ] in
  (match N.changes w ~now:(instant 1.) [ typed N.Waiting ] with
  | [ e ], _ ->
      Alcotest.(check (pair string string))
        "labels of a typed session with an empty label" ("Worker", "Build")
        (e.label, e.full_label)
  | _ -> Alcotest.fail "one waiting event expected");
  (* an agent object with no field is skipped, like a session without agent *)
  Alcotest.(check int)
    "empty agent skipped" 0
    (List.length
       (listing
          (`Assoc
             [
               ( "mesh",
                 `List [ `Assoc [ ("id", `String "x"); ("agent", `Assoc []) ] ]
               );
             ])))

(* ------------------------------------------------------------- signalbus *)

module B = Signal_bus.Make (Int)

let signal_at (r : Signal_bus.reference) =
  match r.at with
  | Signal_bus.At_int n -> ("int", `Int n)
  | Signal_bus.At_float f -> ("float", `Float f)

let test_signal_vectors () =
  let v = load "signalbus.json" in
  let input = member "input" v and expected = member "expected" v in
  List.iter2
    (fun l out ->
      Alcotest.(check string)
        "limit" (str out)
        (match
           Signal_bus.Limit.of_int (match l with `Int n -> n | _ -> 0)
         with
        | Some _ when match l with `Int _ -> true | _ -> false -> "ok"
        | _ -> "invalid"))
    (list (member "limits" input))
    (list (member "limits" expected));
  List.iter2
    (fun case log ->
      let limit =
        Option.get (Signal_bus.Limit.of_int (int (member "limit" case)))
      in
      ignore
        (List.fold_left2
           (fun bus op entry ->
             let bus, result =
               match str (member "op" op) with
               | "publish" -> (
                   match
                     B.publish bus
                       (special (member "envelope" op))
                       ~identity:(int (member "identity" op))
                   with
                   | Ok b -> (b, `String "ok")
                   | Error Signal_bus.Invalid_signal -> (bus, `String "invalid")
                   )
               | "snapshot" -> (bus, `Null)
               | "discard" ->
                   let b, r =
                     B.discard bus
                       ~signal_type:(str (member "type" op))
                       ~kind:(str (member "kind" op))
                       ~id:(str (member "id" op))
                   in
                   (b, `Bool r)
               | "discard_if" ->
                   let below = int (member "below" op) in
                   let b, n =
                     B.discard_if bus (fun _ identity -> identity < below)
                   in
                   (b, `Int n)
               | "clear" -> (B.clear bus, `Null)
               | other -> failwith other
             in
             check_json ~what:"signalbus result" (member "result" entry) result;
             check_json ~what:"signalbus snapshot" (member "snapshot" entry)
               (`List (List.map Signal_bus.reference_to_yojson (B.snapshot bus)));
             bus)
           (B.create limit)
           (list (member "ops" case))
           (list log)))
    (list (member "cases" input))
    (list (member "cases" expected))

(* the kind of number of [at] (Python keeps an int an int) and the order in which
   [discard_if] calls its predicate (publication order) *)
let test_signal_detail () =
  let v = load "signalbus-detail.json" in
  let view bus : Y.t =
    `List
      (List.map
         (fun (r : Signal_bus.reference) ->
           let kind, n = signal_at r in
           (* the sign too: JSON keeps no sign on a zero read back by Node *)
           let negative =
             match r.at with
             | Signal_bus.At_int i -> i < 0
             | Signal_bus.At_float f -> Float.sign_bit f
           in
           `List [ `String r.id; `String kind; n; `Bool negative ])
         (B.snapshot bus))
  in
  ignore
    (List.fold_left2
       (fun bus op expected ->
         match member "publish" op with
         | `Null ->
             let doomed = List.map str (list (member "discard_if" op)) in
             let called = ref [] in
             let bus, n =
               B.discard_if bus (fun (r : Signal_bus.reference) _ ->
                   called := r.id :: !called;
                   List.mem r.id doomed)
             in
             check_json ~what:"discard_if" expected
               (`Assoc
                  [
                    ("called", `List (List.rev_map (fun x -> `String x) !called));
                    ("count", `Int n);
                    ("snapshot", view bus);
                  ]);
             bus
         | envelope -> (
             match B.publish bus (special envelope) ~identity:0 with
             | Ok bus ->
                 check_json ~what:"publish" expected
                   (`Assoc [ ("snapshot", view bus) ]);
                 bus
             | Error _ -> Alcotest.fail "publish"))
       (B.create Signal_bus.Limit.default)
       (list (member "ops" (member "input" v)))
       (list (member "expected" v)))

let envelope id version at : Y.t =
  `Assoc
    [
      ("v", `Int 0);
      ("type", `String "board.updated");
      ("source", `String id);
      ( "object",
        `Assoc
          [
            ("kind", `String "board");
            ("id", `String id);
            ("version", `Int version);
          ] );
      ("at", `Float at);
    ]

let test_signal_model () =
  (* reference model: a list ordered by recency, trimmed to the limit *)
  qcheck ~name:"signalbus: bounded, most recent last, identity private"
    QCheck.(
      make
        Gen.(
          pair (int_range 1 5)
            (list_size (int_range 0 60) (pair (int_range 0 7) (int_range 0 3)))))
    (fun (limit, publications) ->
      let bus = ref (B.create (Option.get (Signal_bus.Limit.of_int limit)))
      and model = ref [] in
      List.iter
        (fun (b, version) ->
          let id = "b" ^ string_of_int b in
          (match B.publish !bus (envelope id version 1.) ~identity:version with
          | Ok x -> bus := x
          | Error _ -> assert false);
          let m =
            List.filter (fun (i, _) -> i <> id) !model @ [ (id, version) ]
          in
          let extra = List.length m - limit in
          model :=
            if extra > 0 then List.filteri (fun i _ -> i >= extra) m else m)
        publications;
      let snap =
        List.map
          (fun (r : Signal_bus.reference) -> (r.id, r.version))
          (B.snapshot !bus)
      in
      snap = !model && B.length !bus <= limit)

let test_signal_discard_if () =
  let bus =
    List.fold_left
      (fun bus (id, identity) ->
        match B.publish bus (envelope id 1 1.) ~identity with
        | Ok b -> b
        | Error _ -> assert false)
      (B.create Signal_bus.Limit.default)
      [ ("a", 1); ("b", 2); ("c", 1) ]
  in
  let bus, n = B.discard_if bus (fun _ identity -> identity = 1) in
  Alcotest.(check int) "removed" 2 n;
  Alcotest.(check (list string))
    "left" [ "b" ]
    (List.map (fun (r : Signal_bus.reference) -> r.id) (B.snapshot bus))

(* ------------------------------------------------------------- wakestate *)

module W = Wake_state

let stored_of case =
  match str (member "file" case) with
  | "missing" -> W.Missing
  | "directory" -> W.Unreadable
  | _ -> (
      match member "text" case with
      | `String text -> (
          match Y.from_string text with
          | `Assoc _ as j -> W.Object j
          | _ -> W.Unreadable
          | exception _ -> W.Unreadable)
      | _ -> W.Missing)

let observe store : Y.t =
  `Assoc
    [
      ( "lines",
        `List
          (List.map
             (fun ((k : W.incarnation), (e : W.entry)) ->
               `List
                 [
                   `String k.name;
                   `Float k.created;
                   `String e.id;
                   `Float e.at;
                   `String
                     (match e.state with
                     | W.Sent -> "sent"
                     | W.Confirmed -> "confirmed"
                     | W.Unconfirmed -> "unconfirmed");
                 ])
             (W.lines store)) );
      ( "doubt_before",
        match W.doubt_before store with Some d -> `Float d | None -> `Null );
      ("lost", `Bool (W.directory_lost store));
    ]

let directory_of = function "private" -> W.Private | _ -> W.Not_private

let test_wake_vectors () =
  let v = load "wakestate.json" in
  let input = member "input" v and expected = member "expected" v in
  List.iter2
    (fun case log ->
      let now = number (member "now" case) in
      let store, save =
        W.load ~now:(instant now)
          ~directory:(directory_of (str (member "directory" case)))
          (stored_of case)
      in
      (* a state "file" that is a directory cannot be replaced: Python's _save fails, the request to save stands *)
      if str (member "file" case) <> "directory" then
        Alcotest.(check bool) "saved" (bool (member "saved" log)) (save = W.Save);
      if save = W.Save && str (member "file" case) <> "directory" then
        check_json ~what:"written state" (member "written" log)
          (W.to_yojson store);
      check_json ~what:"after load" (member "after_load" log) (observe store);
      let dir = ref (directory_of (str (member "directory" case))) in
      ignore
        (List.fold_left2
           (fun store op entry ->
             match str (member "op" op) with
             | "directory" ->
                 (dir :=
                    match str (member "mode" op) with
                    | "private" -> W.Private
                    | _ -> W.Not_private);
                 store
             | _ ->
                 let key : W.incarnation =
                   {
                     name = str (member "name" op);
                     created = number (member "created" op);
                   }
                 in
                 let store, doubted =
                   W.doubted store
                     ~now:(instant (number (member "now" op)))
                     ~directory:!dir key
                 in
                 (match observe store with
                 | `Assoc fields ->
                     check_json ~what:"doubt"
                       ( member "doubted" entry |> fun d ->
                         `Assoc
                           (("doubted", d)
                           :: List.remove_assoc "doubted"
                                (match entry with `Assoc l -> l | _ -> [])) )
                       (`Assoc (("doubted", `Bool doubted) :: fields))
                 | _ -> ());
                 store)
           store
           (list (member "ops" case))
           (list (member "ops" log))))
    (list (member "cases" input))
    (list (member "cases" expected))

let test_wake_model () =
  (* fail closed: a private directory whose file is missing or unreadable puts every incarnation
     created up to now in doubt, and asks for the doubt to be saved *)
  qcheck ~name:"wakestate: a lost file doubts every live incarnation"
    QCheck.(
      make Gen.(triple (float_range 0. 1000.) (float_range 0. 1000.) bool))
    (fun (now, created, missing) ->
      let store, save =
        W.load ~now:(instant now) ~directory:W.Private
          (if missing then W.Missing else W.Unreadable)
      in
      let _, doubted =
        W.doubted store ~now:(instant now) ~directory:W.Private
          { name = "n"; created }
      in
      save = W.Save && doubted = (created <= now))

let test_wake_quirks () =
  (* a private directory with no recorded line: losing its privacy doubts nothing *)
  let store, _ =
    W.load ~now:(instant 10.) ~directory:W.Private
      (W.Object (`Assoc [ ("lines", `List []) ]))
  in
  let _, doubted =
    W.doubted store ~now:(instant 11.) ~directory:W.Not_private
      { name = "n"; created = 1. }
  in
  Alcotest.(check bool) "nothing to lose" false doubted;
  (* the version field is not checked *)
  let _, save =
    W.load ~now:(instant 10.) ~directory:W.Private
      (W.Object (`Assoc [ ("version", `Int 99); ("lines", `List []) ]))
  in
  Alcotest.(check bool) "version ignored" true (save = W.No_save);
  Alcotest.(check bool)
    "modes" true
    (W.classify ~is_directory:true ~owned_by_caller:true ~mode:0o700 = W.Private
    && W.classify ~is_directory:true ~owned_by_caller:true ~mode:0o750
       = W.Not_private
    && W.classify ~is_directory:true ~owned_by_caller:false ~mode:0o700
       = W.Not_private
    && W.classify ~is_directory:false ~owned_by_caller:true ~mode:0o600
       = W.Not_private)

(* ------------------------------------------------------- sessionrequests *)

module R = Session_requests

let rid k =
  String.make 1 'r'
  ^ String.make (23 - String.length (string_of_int k)) '0'
  ^ string_of_int k

let secret k =
  String.make 1 'l'
  ^ String.make (31 - String.length (string_of_int k)) '0'
  ^ string_of_int k

let view_json (v : R.view) : Y.t =
  let opt = function Some s -> `String s | None -> `Null in
  `Assoc
    ([
       ("id", `String (R.Request_id.to_string v.id));
       ("action", `String v.action);
       ("source", R.Source.to_yojson v.source);
       ("preset", opt v.preset);
       ("name", opt v.name);
       ("model", opt v.model);
       ("account", opt v.account);
       ("from_account", opt v.from_account);
       ("state", `String (R.state_to_string v.state));
       ("created_at", `Float v.created_at);
       ("result", v.result);
       ( "lease_expires_at",
         match v.lease_expires_at with Some f -> `Float f | None -> `Null );
     ]
    @ (if v.action = "settings" then
         [ ("effort", opt v.effort); ("conversation", opt v.conversation) ]
       else [])
    @
    match v.switch_binding with
    | Some b -> [ ("switch_binding", b) ]
    | None -> [])

let view_opt = function Some v -> view_json v | None -> `Null

let replay_requests ~on_step case expected_log =
  let max_terminal = int (member "maxTerminal" case) in
  let now = ref 10.
  and protected : (string, unit) Hashtbl.t = Hashtbl.create 8 in
  let store =
    ref
      (R.empty
         ~retain_terminal:(fun id ->
           Hashtbl.mem protected (R.Request_id.to_string id))
         ~max_terminal ())
  in
  let target_string op =
    match member "ref" op with `Int k -> rid k | _ -> str (member "id" op)
  in
  let target op = R.Request_id.key (target_string op) in
  let nonce j =
    R.Lease_secret.key
      (match j with
      | `Assoc _ -> secret (int (member "ref" j))
      | `String s -> s
      | _ -> "")
  in
  List.iteri
    (fun index op ->
      let at = instant !now in
      let kind = str (member "op" op) in
      let result : Y.t =
        match kind with
        | "create" -> (
            let source =
              Option.get (R.Source.of_yojson (special (member "source" op)))
            in
            let strings = function `List l -> List.map str l | _ -> [] in
            let current =
              match member "current" op with `String s -> Some s | _ -> None
            in
            let current_account = Option.bind current R.Account.of_string in
            let conversation =
              match member "conversation" op with
              | `String s -> Some s
              | _ -> None
            in
            let switch_binding =
              match member "binding" op with `Null -> None | b -> Some b
            in
            match
              R.create !store ~now:at
                ~id:
                  (Option.get
                     (R.Request_id.of_token
                        (rid
                           (match member "idRef" op with
                           | `Int k -> k
                           | _ -> index))))
                ~source ~body:(member "body" op)
                ~enabled_agents:(strings (member "enabled" op))
                ~resumable:(strings (member "resumable" op))
                ?current_account ?conversation ?switch_binding
                ~unique_active_switch:(bool (member "unique" op))
                ()
            with
            | Ok (s, v) ->
                store := s;
                view_json v
            | Error R.Duplicate_id ->
                (* Python: sqlite3.IntegrityError, not a ValueError *)
                `Assoc
                  [ ("integrity", `String (R.error_message R.Duplicate_id)) ]
            | Error e -> `Assoc [ ("error", `String (R.error_message e)) ])
        | "claim" -> (
            match R.Tab_nonce.of_string (str (member "tab" op)) with
            | None ->
                `Assoc
                  [
                    ("error", `String (R.error_message R.Invalid_tab_identity));
                  ]
            | Some tab_nonce -> (
                let claim_nonce =
                  match member "claimNonce" op with
                  | `Null -> None
                  | j -> Some (nonce j)
                in
                let s, g =
                  R.claim !store ~now:at ~id:(target op) ~tab_nonce ?claim_nonce
                    ~fresh:(Option.get (R.Lease_secret.of_token (secret index)))
                    ()
                in
                store := s;
                match g with
                | None -> `Null
                | Some g ->
                    `Assoc
                      [
                        ("request", view_json g.request);
                        ( "tab_nonce",
                          `String (R.Tab_nonce.to_string g.tab_nonce) );
                        ( "claim_nonce",
                          `String (R.Lease_secret.to_string g.claim_nonce) );
                        ("lease_expires_at", `Float g.lease_expires_at);
                      ]))
        | "decide" ->
            let options =
              match member "options" op with
              | `List l -> Some (List.map str l)
              | _ -> None
            in
            let revision =
              match member "revision" op with `String s -> Some s | _ -> None
            in
            let s, v =
              R.decide !store ~now:at ~id:(target op)
                ~approve:(bool (member "approve" op))
                ~claim_nonce:(nonce (member "nonce" op))
                ?approved_options:options ?options_revision:revision ()
            in
            store := s;
            view_opt v
        | "existing_decision" ->
            let s, v =
              R.existing_decision !store ~now:at ~id:(target op)
                ~approve:(bool (member "approve" op))
                ~claim_nonce:(nonce (member "nonce" op))
            in
            store := s;
            view_opt v
        | "begin" -> (
            let s, r = R.begin_execution !store ~now:at ~id:(target op) in
            store := s;
            match r with
            | None -> `Null
            | Some (v, options) -> (
                match (view_json v, options) with
                | `Assoc l, Some o when v.action = "create" ->
                    `Assoc
                      (l
                      @ [
                          ( "_approved_options",
                            `List (List.map (fun x -> `String x) o) );
                        ])
                | j, _ -> j))
        | "finish" ->
            let detail =
              match special (member "detail" op) with `Assoc l -> l | _ -> []
            in
            let error =
              match member "error" op with `String s -> Some s | _ -> None
            in
            let s, v =
              R.finish !store ~now:at ~id:(target op)
                ~result:(member "result" op) ?error ~detail ()
            in
            store := s;
            view_opt v
        | "pending" ->
            let s, l = R.pending !store ~now:at in
            store := s;
            `List (List.map view_json l)
        | "approved" ->
            let s, l = R.approved !store ~now:at in
            store := s;
            `List (List.map view_json l)
        | "status" ->
            let s, v = R.status !store ~now:at ~id:(target op) in
            store := s;
            view_opt v
        | "own" ->
            let s, v =
              R.own !store ~now:at ~id:(target op)
                ~source:
                  (Option.get
                     (R.Source.of_yojson (special (member "source" op))))
            in
            store := s;
            view_opt v
        | "advance" ->
            now := !now +. number (member "dt" op);
            `Null
        | "reopen" ->
            store := R.reopen !store ~now:at;
            `Null
        | "protect" ->
            Hashtbl.replace protected (target_string op) ();
            `Null
        | "unprotect" ->
            Hashtbl.remove protected (target_string op);
            `Null
        | other -> failwith other
      in
      on_step index kind result !store (List.nth (list expected_log) index))
    (list (member "ops" case))

let requests_vectors file () =
  let v = load file in
  let input = member "input" v and expected = member "expected" v in
  (* every case is replayed; the first difference of each failing case is reported *)
  let failures = ref [] in
  List.iteri
    (fun n (case, log) ->
      try
        replay_requests case log ~on_step:(fun index kind result store entry ->
            check_json
              ~what:(Printf.sprintf "case %d op %d (%s) result" n index kind)
              (special (member "result" entry))
              result;
            let rows =
              List.map
                (fun r ->
                  match r with
                  | `List [ `String id; `String st ] -> (id, st)
                  | _ -> failwith "row")
                (list (member "rows" entry))
            in
            if rows <> R.raw_states store then
              Alcotest.failf "case %d op %d (%s) stored states differ" n index
                kind)
      with e -> failures := Printexc.to_string e :: !failures)
    (List.combine
       (list (member "cases" input))
       (list (member "cases" expected)));
  match List.rev !failures with
  | [] -> ()
  | l ->
      Alcotest.failf "%d case(s) differ:@.%s" (List.length l)
        (String.concat "\n" l)

(* Model-based properties over random operation sequences. Facts checked on every step:
   - never more than [max_active] non-terminal rows;
   - nothing in flight survives [reopen]: executing rows become [execution_unknown], never replayed;
   - only the holder of the current lease decides (a wrong secret leaves the store unchanged);
   - a retained terminal result is never purged;
   - an approved launch always carries its option snapshot. *)

type op =
  | Create of int * string
  | Claim of int
  | Decide of int * bool * bool
  | Begin of int
  | Finish of int * bool
  | Advance of float
  | Reopen
  | Protect of int

let op_gen =
  QCheck.Gen.(
    oneof_weighted
      [
        ( 5,
          map2
            (fun s a -> Create (s, a))
            (int_range 0 2)
            (oneof_list [ "create"; "restart"; "settings" ]) );
        (4, map (fun r -> Claim r) (int_range 0 6));
        (4, map3 (fun r a ok -> Decide (r, a, ok)) (int_range 0 6) bool bool);
        (3, map (fun r -> Begin r) (int_range 0 6));
        (3, map2 (fun r e -> Finish (r, e)) (int_range 0 6) bool);
        (2, map (fun d -> Advance d) (oneof_list [ 1.; 44.; 46.; 899.; 901. ]));
        (1, return Reopen);
        (1, map (fun r -> Protect r) (int_range 0 6));
      ])

let sources = [| "alpha"; "beta"; "gamma" |]

let source_json i =
  `Assoc
    [
      ("id", `String sources.(i));
      ("created", `Float 1.);
      ("agent", `String "codex");
    ]

let is_terminal_state = function
  | "rejected" | "completed" | "failed" | "execution_unknown" -> true
  | _ -> false

let run_model ops =
  let now = ref 10. and protected = Hashtbl.create 4 in
  let store =
    ref
      (R.empty
         ~retain_terminal:(fun id ->
           Hashtbl.mem protected (R.Request_id.to_string id))
         ~max_terminal:3 ())
  in
  let created = ref []
  and leases = Hashtbl.create 4
  and counter = ref 0
  and ok = ref true in
  let fail msg =
    if !ok then (
      prerr_endline msg;
      ok := false)
  in
  let id_of k =
    match List.nth_opt (List.rev !created) k with Some i -> i | None -> "nope"
  in
  let at () = instant !now in
  List.iter
    (fun op ->
      incr counter;
      let n = !counter in
      let kept =
        List.filter
          (fun (id, s) -> Hashtbl.mem protected id && is_terminal_state s)
          (R.raw_states !store)
      in
      (match op with
      | Create (s, action) -> (
          let body =
            match action with
            | "settings" ->
                `Assoc
                  [ ("action", `String "settings"); ("effort", `String "low") ]
            | a ->
                `Assoc
                  ([ ("action", `String a) ]
                  @ if a = "create" then [ ("preset", `String "codex") ] else []
                  )
          in
          match
            R.create !store ~now:(at ())
              ~id:(Option.get (R.Request_id.of_token (rid n)))
              ~source:(Option.get (R.Source.of_yojson (source_json s)))
              ~body ~enabled_agents:[ "codex" ] ~resumable:[ "codex" ]
              ~conversation:"conversation-id" ()
          with
          | Ok (st, v) ->
              store := st;
              created := rid n :: !created;
              if v.state <> R.Pending then fail "a new request is pending"
          | Error _ -> ())
      | Claim r ->
          let st, g =
            R.claim !store ~now:(at ())
              ~id:(R.Request_id.key (id_of r))
              ~tab_nonce:
                (Option.get (R.Tab_nonce.of_string (String.make 32 'a')))
              ~fresh:(Option.get (R.Lease_secret.of_token (secret n)))
              ()
          in
          store := st;
          Option.iter
            (fun (g : R.grant) ->
              Hashtbl.replace leases (id_of r)
                (R.Lease_secret.to_string g.claim_nonce))
            g
      | Decide (r, approve, right) ->
          let secret =
            if right then
              Option.value (Hashtbl.find_opt leases (id_of r)) ~default:"zzz"
            else "wrong-secret"
          in
          let before = R.raw_states !store in
          let st, v =
            R.decide !store ~now:(at ())
              ~id:(R.Request_id.key (id_of r))
              ~approve
              ~claim_nonce:(R.Lease_secret.key secret)
              ~approved_options:[ "--m" ] ~options_revision:"rev" ()
          in
          if (not right) && v <> None then fail "a wrong secret decided";
          (* a wrong secret changes nothing but the pruning every call does *)
          if
            (not right)
            && R.raw_states st
               <> R.raw_states
                    (fst
                       (R.status !store ~now:(at ()) ~id:(R.Request_id.key "-")))
            && before <> []
          then fail "a wrong secret changed a request";
          store := st
      | Begin r ->
          let st, res =
            R.begin_execution !store ~now:(at ())
              ~id:(R.Request_id.key (id_of r))
          in
          store := st;
          Option.iter
            (fun ((v : R.view), options) ->
              if v.action = "create" && options = None then
                fail "an approved launch lost its snapshot";
              if v.state <> R.Executing then
                fail "begin_execution yields an executing row")
            res
      | Finish (r, error) ->
          let st, _ =
            R.finish !store ~now:(at ())
              ~id:(R.Request_id.key (id_of r))
              ?error:(if error then Some "boom" else None)
              ()
          in
          store := st
      | Advance d -> now := !now +. d
      | Reopen ->
          store := R.reopen !store ~now:(at ());
          if
            List.exists
              (fun (_, s) ->
                s = "executing" || s = "settings_executing"
                || s = "native_executing")
              (R.raw_states !store)
          then fail "an execution survived a restart"
      | Protect r -> Hashtbl.replace protected (id_of r) ());
      if R.active_count !store > R.max_active then fail "active quota exceeded";
      (* a protected terminal row present before the operation stays, unchanged *)
      List.iter
        (fun (id, s) ->
          if List.assoc_opt id (R.raw_states !store) <> Some s then
            fail ("a protected terminal row was lost: " ^ id))
        kept)
    ops;
  !ok

let test_requests_model () =
  qcheck ~name:"sessionrequests: invariants over random operation sequences"
    (QCheck.make QCheck.Gen.(list_size (int_range 1 80) op_gen))
    run_model

let test_requests_retention () =
  (* a protected terminal result survives expiry and the budget *)
  let protected = ref [] in
  let store =
    ref
      (R.empty
         ~retain_terminal:(fun id ->
           List.mem (R.Request_id.to_string id) !protected)
         ~max_terminal:0 ())
  in
  let now = ref 10. in
  let source = Option.get (R.Source.of_yojson (source_json 0)) in
  let id = rid 1 in
  let key = R.Request_id.key id in
  (match
     R.create !store ~now:(instant !now)
       ~id:(Option.get (R.Request_id.of_token id))
       ~source
       ~body:(`Assoc [ ("action", `String "restart") ])
       ~enabled_agents:[ "codex" ] ~resumable:[ "codex" ] ()
   with
  | Ok (s, _) -> store := s
  | Error _ -> Alcotest.fail "create");
  let tab = Option.get (R.Tab_nonce.of_string (String.make 32 'a')) in
  let s, g =
    R.claim !store ~now:(instant !now) ~id:key ~tab_nonce:tab
      ~fresh:(Option.get (R.Lease_secret.of_token (secret 2)))
      ()
  in
  store := s;
  let g = Option.get g in
  let s, v =
    R.decide !store ~now:(instant !now) ~id:key ~approve:true
      ~claim_nonce:(R.Lease_secret.key (R.Lease_secret.to_string g.claim_nonce))
      ()
  in
  store := s;
  Alcotest.(check bool) "approved" true (v <> None);
  let s, _ = R.begin_execution !store ~now:(instant !now) ~id:key in
  store := s;
  protected := [ id ];
  let s, v = R.finish !store ~now:(instant !now) ~id:key ~error:"inspect" () in
  store := s;
  Alcotest.(check bool) "kept by the budget" true (v <> None);
  now := !now +. R.ttl +. 1.;
  let _, v = R.status !store ~now:(instant !now) ~id:key in
  Alcotest.(check (option string))
    "kept across expiry" (Some "failed")
    (Option.map (fun (v : R.view) -> R.state_to_string v.state) v)

let test_requests_quirks () =
  (* a refused create rolls back the pruning it did first: the expired pending row is still there *)
  let source = Option.get (R.Source.of_yojson (source_json 0)) in
  let s0 = R.empty () in
  let create s ~now k body =
    R.create s ~now:(instant now)
      ~id:(Option.get (R.Request_id.of_token (rid k)))
      ~source ~body ~enabled_agents:[ "codex" ] ~resumable:[ "codex" ] ()
  in
  let s1 =
    match create s0 ~now:0. 1 (`Assoc [ ("action", `String "restart") ]) with
    | Ok (s, _) -> s
    | Error _ -> Alcotest.fail "c1"
  in
  (match create s1 ~now:2000. 2 (`Assoc [ ("action", `String "nope") ]) with
  | Error R.Invalid_session_action -> ()
  | _ -> Alcotest.fail "refused");
  Alcotest.(check int)
    "the expired row is untouched by a refusal" 1 (R.length s1);
  let s2, _ = R.status s1 ~now:(instant 2000.) ~id:(R.Request_id.key "x") in
  Alcotest.(check int) "and pruned by a read" 0 (R.length s2);
  (* a duplicated key in a body is refused (Python keeps the last value) *)
  match
    create s0 ~now:0. 3
      (`Assoc [ ("action", `String "restart"); ("action", `String "restart") ])
  with
  | Error R.Invalid_request_fields -> ()
  | _ -> Alcotest.fail "duplicate key"

let () =
  Alcotest.run "server_state"
    [
      ( "notify",
        [
          Alcotest.test_case "vectors from notify.py" `Quick
            (notify_vectors "notify.json");
          Alcotest.test_case "settle and spacing boundaries from notify.py"
            `Quick
            (notify_vectors "notify-timing.json");
          Alcotest.test_case "model" `Quick test_notify_model;
          Alcotest.test_case "quirks" `Quick test_notify_quirks;
        ] );
      ( "signalbus",
        [
          Alcotest.test_case "vectors from signalbus.py" `Quick
            test_signal_vectors;
          Alcotest.test_case "model" `Quick test_signal_model;
          Alcotest.test_case "discard_if" `Quick test_signal_discard_if;
          Alcotest.test_case
            "number kinds and discard_if order from signalbus.py" `Quick
            test_signal_detail;
        ] );
      ( "wakestate",
        [
          Alcotest.test_case "vectors from wakestate.py" `Quick
            test_wake_vectors;
          Alcotest.test_case "model" `Quick test_wake_model;
          Alcotest.test_case "quirks" `Quick test_wake_quirks;
        ] );
      ( "sessionrequests",
        [
          Alcotest.test_case "vectors from sessionrequests.py" `Quick
            (requests_vectors "sessionrequests.json");
          Alcotest.test_case
            "authority and quota boundaries from sessionrequests.py" `Quick
            (requests_vectors "sessionrequests-authority.json");
          Alcotest.test_case "model" `Quick test_requests_model;
          Alcotest.test_case "retention" `Quick test_requests_retention;
          Alcotest.test_case "quirks" `Quick test_requests_quirks;
        ] );
    ]
