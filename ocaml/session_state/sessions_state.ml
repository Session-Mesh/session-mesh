(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module P = Py_json

type host = Host_ok | Host_silent | Host_restarted

let host_to_string = function Host_ok -> "ok" | Host_silent -> "silent" | Host_restarted -> "restarted"
let host_silent_after = 1.0
let removed_keep = 600.

type t = {
  mutable generation : int;
  mutable floor : int;
  instance : string;
  mutable rows : (string * Y.t) list;  (* name -> row, in listing order *)
  mutable marks : (string * (int * string)) list;
  mutable removed : (string * (int * float)) list;
  mutable top : (string * Y.t) list option;
  mutable external_mark : int * string option;
  mutable ready : int;
  mutable texts : (string * string) list;
  mutable host : host;
  mutable identity : string option;
  mutable reading : (string * float) list;
  mutable listed : float * (string * float) list;
  mutable update : Y.t;
  mutable session_requests : Y.t;
  mutable agent_mail_consent : Y.t;
  mutable forge_watch_requests : Y.t;
  mutable forge_watch : Y.t;
  mutable started : int;
  mutable finished : int;
  mutable read_done : float;
  mutable tick : int;
}

let forge_watch_off = `Assoc [ ("enabled", `Bool false); ("autoApprove", `Bool false) ]

let create ~now ~instance =
  let g = int_of_float (now *. 1000.) in
  { generation = g; floor = g; instance; rows = []; marks = []; removed = []; top = None;
    external_mark = (g, None); ready = 0;
    texts = [ ("external", "[]"); ("folders", "[]"); ("management", "{\"state\": \"pending\"}") ];
    host = Host_ok; identity = None; reading = []; listed = (0., []); update = `Null;
    session_requests = `List []; agent_mail_consent = `List [];
    forge_watch_requests = `List []; forge_watch = forge_watch_off; started = 0; finished = 0; read_done = 0.;
    tick = 0 }

let generation t = t.generation
let floor t = t.floor
let ready t = t.ready
let read_done t = t.read_done
let host t = t.host
let has_top t = t.top <> None
let row_names t = List.map fst t.rows
let tick t = t.tick

let set_extras t ?update ?session_requests ?agent_mail_consent ?forge_watch_requests ?forge_watch () =
  Option.iter (fun v -> t.update <- v) update;
  Option.iter (fun v -> t.session_requests <- v) session_requests;
  Option.iter (fun v -> t.agent_mail_consent <- v) agent_mail_consent;
  Option.iter (fun v -> t.forge_watch_requests <- v) forge_watch_requests;
  Option.iter (fun v -> t.forge_watch <- v) forge_watch

let name_of row = match Jx.get "name" row with `String s -> s | _ -> invalid_arg "row without a name"

(* dict[key] = value: in place when present *)
let dict_set k v l =
  if List.mem_assoc k l then List.map (fun (k', v') -> if k' = k then (k', v) else (k', v')) l else l @ [ (k, v) ]

let dumps_sorted v = P.dumps ~sort_keys:true v

let ready_count v = match v with `Bool true -> 1 | `Int n -> n | _ -> 0

let publish t ~now rows top =
  let fresh = List.fold_left (fun acc row -> dict_set (name_of row) row acc) [] rows in
  let changed =
    List.filter_map
      (fun row ->
        let name = name_of row in
        let mark = dumps_sorted row in
        let old = match List.assoc_opt name t.marks with Some (_, m) -> Some m | None -> None in
        if old <> Some mark then Some (name, mark) else None)
      rows
  in
  let gone = List.filter (fun (name, _) -> not (List.mem_assoc name fresh)) t.rows |> List.map fst in
  let external_ = dumps_sorted (match List.assoc_opt "external" top with Some v -> v | None -> `Null) in
  if changed <> [] || gone <> [] || Some external_ <> snd t.external_mark then t.generation <- t.generation + 1;
  List.iter
    (fun (name, mark) ->
      t.marks <- dict_set name (t.generation, mark) t.marks;
      t.removed <- List.remove_assoc name t.removed)
    changed;
  List.iter
    (fun name ->
      t.marks <- List.remove_assoc name t.marks;
      t.removed <- dict_set name (t.generation, now) t.removed)
    gone;
  if Some external_ <> snd t.external_mark then t.external_mark <- (t.generation, Some external_);
  List.iter
    (fun (name, (generation, at)) ->
      if now -. at > removed_keep then (
        t.removed <- List.remove_assoc name t.removed;
        t.floor <- max t.floor generation))
    t.removed;
  t.rows <- fresh;
  t.top <- Some top;
  t.texts <- List.filter_map (fun (k, v) -> if k = "now" then None else Some (k, P.dumps v)) top;
  t.ready <- List.fold_left (fun n (_, row) -> n + ready_count (Jx.get "ready" row)) 0 fresh;
  t.tick <- t.tick + 1

let silent t ~mono =
  t.host = Host_silent
  || List.exists (fun (_, began) -> mono -. began > host_silent_after && began > t.read_done) t.reading

let answer t ~since ~now ~mono ~client_version ~restore_guard =
  let delta =
    t.top <> None
    && match since with Some s -> t.floor <= s && s <= t.generation | None -> false
  in
  let since_v = Option.value since ~default:0 in
  let rows =
    List.filter_map
      (fun (name, _) ->
        let generation, text = List.assoc name t.marks in
        if (not delta) || generation > since_v then Some text else None)
      t.rows
  in
  let texts =
    if delta && fst t.external_mark <= since_v then List.filter (fun (k, _) -> k <> "external") t.texts else t.texts
  in
  let removed =
    if delta then
      [ ( "removed",
          `List
            (List.filter_map (fun (name, (g, _)) -> if g > since_v then Some (`String name) else None) t.removed) ) ]
    else []
  in
  let fields =
    removed
    @ [ ("update", t.update); ("sessionRequests", t.session_requests); ("agentMailConsent", t.agent_mail_consent);
        ("forgeWatchRequests", t.forge_watch_requests); ("forgeWatch", t.forge_watch);
        ("client_version", `String client_version); ("restore_guard", `String restore_guard);
        ("now", `Float now); ("generation", `Int t.generation); ("full", `Bool (not delta));
        ("counts", `Assoc [ ("total", `Int (List.length t.rows)); ("ready", `Int t.ready) ]);
        ("complete", `Bool (t.top <> None && t.ready = List.length t.rows));
        ("instance", `String t.instance);
        ("host", `String (host_to_string (if silent t ~mono then Host_silent else t.host))) ]
  in
  let parts = List.map (fun (k, text) -> P.dumps (`String k) ^ ": " ^ text) texts in
  let encoded = P.dumps (`Assoc fields) in
  let encoded = String.sub encoded 1 (String.length encoded - 2) in
  "{" ^ String.concat ", " (parts @ [ encoded; "\"mesh\": [" ^ String.concat "," rows ^ "]" ]) ^ "}"

let parse_since = function
  | Some s when String.length s >= 1 && String.length s <= 16 && String.for_all (fun c -> c >= '0' && c <= '9') s ->
      int_of_string_opt s
  | _ -> None

let num_of row k = match Jx.num (Jx.get k row) with Some f -> f | None -> 0.

(* _mesh_order: (rank is not None, rank or -created) *)
let order_key row =
  match Jx.num (Jx.get "rank" row) with
  | Some r -> (true, r)
  | None -> (false, -.num_of row "created")

let live (t : t) rows =
  let _, set = t.listed in
  let kept =
    List.fold_left
      (fun acc row ->
        let name = name_of row in
        if List.mem (name, num_of row "created") set && not (List.mem_assoc name acc) then acc @ [ (name, row) ]
        else acc)
      [] rows
  in
  List.stable_sort (fun (_, a) (_, b) -> compare (order_key a) (order_key b)) kept |> List.map snd

type read = { raw : Y.t list; listed : bool; order : float }

let attached t raw =
  List.filter_map
    (fun s ->
      match List.assoc_opt (name_of s) t.rows with
      | Some row when num_of row "created" = num_of s "created" && Jx.get "attached" row <> Jx.get "attached" s ->
          Some (Jx.set "attached" (Jx.get "attached" s) row)
      | _ -> None)
    raw

let members_inner (t : t) ~now raw order ~build =
  t.listed <- (order, List.map (fun s -> (name_of s, num_of s "created")) raw);
  let is_new s =
    match List.assoc_opt (name_of s) t.rows with
    | Some row -> Jx.num (Jx.get "created" row) <> Jx.num (Jx.get "created" s)
    | None -> true
  in
  let new_ = List.filter is_new raw in
  if t.top <> None && new_ = [] && attached t raw = [] && List.length t.rows = List.length raw then ()
  else
    let rows, default_top = build new_ in
    (* Python awaits its two reads here: a newer host list published meanwhile ends this one *)
    if order >= fst t.listed then
      let top = match t.top with Some (_ :: _ as top) -> top | Some [] | None -> default_top in
      let all = attached t raw @ List.map snd t.rows @ rows in
      publish t ~now (live t all) top

let members (t : t) ~now (read : read) ~build =
  if read.order >= fst t.listed then (
    t.host <- (if not read.listed then Host_silent else if t.host = Host_silent then Host_ok else t.host);
    if read.listed then members_inner t ~now read.raw read.order ~build);
  if read.order >= fst t.listed then t.read_done <- Float.max t.read_done read.order;
  t.tick <- t.tick + 1

let begin_read t ~key ~mono = t.reading <- dict_set key mono t.reading
let end_read t ~key = t.reading <- List.remove_assoc key t.reading
let round_started t = t.started <- t.started + 1
let round_finished t = t.finished <- t.finished + 1
let next_ticket t = t.started + 1

let answered ~finished ~ticket ~read_done ~host ~start ~mono ~seconds ~wait_complete =
  let waited = mono -. start in
  finished >= ticket || waited > seconds
  || ((not wait_complete) && (read_done >= start || (host = Host_silent && waited > host_silent_after)))

let wait_answered t ~ticket ~start ~mono ~seconds ~wait_complete =
  answered ~finished:t.finished ~ticket ~read_done:t.read_done ~host:t.host ~start ~mono ~seconds ~wait_complete

let round_host t ~listed ~identity =
  if listed then (
    t.host <-
      (match (identity, t.identity) with
      | Some a, Some b when a <> b -> Host_restarted
      | _ -> Host_ok);
    t.identity <- (match identity with Some _ -> identity | None -> t.identity))

let round_publish t ~now ~rows ~top ~unconfirmed =
  let rows =
    List.map
      (fun row ->
        let row = Jx.set "ready" (`Bool true) row in
        if List.mem (name_of row, num_of row "created") unconfirmed then Jx.set "wake_unconfirmed" (`Bool true) row
        else row)
      rows
  in
  publish t ~now (live t (rows @ List.map snd t.rows)) top

let scoped_row_of_listing ~listed ~rows ~interactive ~name ~created =
  if not listed then Error `Unavailable
  else
    let matches = function
      | `Assoc fields -> List.assoc_opt "name" fields = Some (`String name)
      | _ -> false
    in
    match List.filter matches rows with
    | [ (`Assoc fields as row) ] ->
        let open Y.Util in
        let actual = match member "created" row with
          | `Float f -> f | `Int n -> float_of_int n | _ -> nan in
        if name = "" || member "kind" row <> `String "mesh"
           || List.length fields <> List.length (List.sort_uniq String.compare (List.map fst fields))
           || not (Float.is_finite created) || created <= 0. || actual <> created
           || member "name" row <> `String name || member "id" row <> `String name
        then Error `Out_of_scope
        else
          let allowed = [ "kind"; "id"; "name"; "created"; "ready"; "label"; "known_agent" ] in
          let caps =
            match member "pty_capabilities" row with
            | `List xs when interactive ->
                let supported = List.filter (fun x -> List.mem x xs)
                    [ `String "acknowledged_input_v2"; `String "acknowledged_input_v1" ] in
                [ "pty_capabilities", `List supported ]
            | _ -> []
          in
          let safe = `Assoc (caps @ List.filter (function
            | key, (`String _ | `Int _ | `Float _ | `Bool _ | `Null) -> List.mem key allowed
            | _ -> false) fields) in
          if String.length (Y.to_string safe) > 8192 then Error `Too_large else Ok safe
    | _ -> Error `Out_of_scope

let scoped_row t ~interactive ~mono ~name ~created =
  let listed = t.top <> None && t.host = Host_ok && not (silent t ~mono) in
  scoped_row_of_listing ~listed ~rows:(List.map snd t.rows) ~interactive ~name ~created
