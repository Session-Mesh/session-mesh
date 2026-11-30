(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Session_id = struct
  type t = string

  let of_string s = s
  let to_string s = s
  let compare = String.compare
end

module Ids = Map.Make (String)
module Id_set = Set.Make (String)

type status = Waiting | Busy | Idle | Shell | Other of string
type agent_type = Claude | Codex | Other_type of string | Untyped

type agent = {
  status : status option;
  said : string option;
  waiting_for : string option;
  title : string option;
  name : string option;
  kind : agent_type;
}

type session = {
  id : Session_id.t;
  label : string option;
  name : string option;
  agent : agent;
}

type decode_error = Not_an_object | Missing_id | Bad_field of string

let status_of_string = function
  | "waiting" -> Waiting
  | "busy" -> Busy
  | "idle" -> Idle
  | "shell" -> Shell
  | s -> Other s

let agent_type_of_string = function
  | "" -> Untyped
  | "claude" -> Claude
  | "codex" -> Codex
  | s -> Other_type s

let settle_seconds = function
  | Claude -> 5.
  | Codex -> 60.
  | Other_type _ | Untyped -> 30.

let spacing = 30.
let title_max = 60
let body_max = 140
let question_dialog = "input needed"

(* ---------------------------------------------------------------- decoding *)

let ( let* ) = Result.bind

(* Python truthiness for a string field: absent, null and "" are the same. *)
let str_field obj name =
  match Json_obj.find obj name with
  | None | Some `Null -> Ok None
  | Some (`String "") -> Ok None
  | Some (`String s) -> Ok (Some s)
  | Some _ -> Error (Bad_field name)

let obj_of j =
  match Json_obj.of_yojson j with
  | Ok o -> Ok o
  | Error _ -> Error Not_an_object

let session_of_yojson j =
  let* s = obj_of j in
  match Json_obj.find s "agent" with
  | None | Some `Null -> Ok None
  | Some (`Assoc []) -> Ok None
  | Some (`Assoc _ as a) ->
      let* a = obj_of a in
      let* id =
        match Json_obj.find s "id" with
        | Some (`String id) -> Ok id
        | None -> Error Missing_id
        | Some _ -> Error (Bad_field "id")
      in
      let* label = str_field s "label" in
      let* name = str_field s "name" in
      let* status =
        match Json_obj.find a "status" with
        | None | Some `Null -> Ok None
        | Some (`String x) -> Ok (Some (status_of_string x))
        | Some _ -> Error (Bad_field "status")
      in
      (* "" stays distinct from None in [said] and [waiting_for]: it is what
         `said or waiting_for` yields, and the detail of a "finished" *)
      let raw_field name =
        match Json_obj.find a name with
        | None | Some `Null -> Ok None
        | Some (`String s) -> Ok (Some s)
        | Some _ -> Error (Bad_field name)
      in
      let* said = raw_field "said" in
      let* waiting_for = raw_field "waiting_for" in
      let* title = str_field a "title" in
      let* aname = str_field a "name" in
      let* kind = str_field a "type" in
      let kind =
        match kind with None -> Untyped | Some k -> agent_type_of_string k
      in
      Ok
        (Some
           {
             id;
             label;
             name;
             agent = { status; said; waiting_for; title; name = aname; kind };
           })
  | Some (`String "") | Some (`List []) | Some (`Int 0) | Some (`Bool false) ->
      Ok None
  | Some (`Float f) when f = 0. -> Ok None (* 0.0 and -0.0 are falsy too *)
  | Some _ -> Error (Bad_field "agent")

let listing_of_yojson j =
  let* d = obj_of j in
  let sessions name =
    match Json_obj.find d name with
    | None -> Ok []
    | Some (`List l) ->
        List.fold_left
          (fun acc s ->
            let* acc = acc in
            let* s = session_of_yojson s in
            Ok (match s with None -> acc | Some s -> s :: acc))
          (Ok []) l
        |> Result.map List.rev
    | Some _ -> Error (Bad_field name)
  in
  let* mesh = sessions "mesh" in
  let* external_ = sessions "external" in
  Ok (mesh @ external_)

(* ------------------------------------------------------------------- state *)

type event_kind = Event_waiting | Event_question | Event_finished

type event = {
  id : Session_id.t;
  kind : event_kind;
  label : string;
  full_label : string;
  type_name : string;
  detail : string option;
}

type gate = Wait | Done

module Sent = Map.Make (struct
  type t = string * gate

  let compare (a, ga) (b, gb) =
    let c = String.compare a b in
    if c <> 0 then c else compare ga gb
end)

type t = {
  status : status Ids.t;
  idle_at : float Ids.t;
  asking : Id_set.t;
  question : string Ids.t; (* absent = Python's None *)
  sent : float Sent.t;
}

let empty =
  {
    status = Ids.empty;
    idle_at = Ids.empty;
    asking = Id_set.empty;
    question = Ids.empty;
    sent = Sent.empty;
  }

let tracked t = List.map fst (Ids.bindings t.status)
let first_some a b = match a with Some _ -> a | None -> b

(* Python truthiness of an optional string: "" is false *)
let truthy = function Some "" -> None | s -> s

(* Python's [or] chain: an empty label falls through, also on a session built
   in OCaml rather than decoded *)
let plain_label (s : session) =
  match
    first_some (truthy s.label)
      (first_some (truthy s.agent.name) (truthy s.name))
  with
  | Some l -> l
  | None -> "session"

let full_label (s : session) =
  match
    first_some (truthy s.label)
      (first_some (truthy s.agent.title)
         (first_some (truthy s.agent.name) (truthy s.name)))
  with
  | Some l -> l
  | None -> "session"

let make_event (s : session) kind detail =
  {
    id = s.id;
    kind;
    label = plain_label s;
    full_label = full_label s;
    type_name =
      (match s.agent.kind with
      | Claude -> "claude"
      | Codex -> "codex"
      | Other_type x -> x
      | Untyped -> "agent");
    detail;
  }

(* Spacing gate: true (and records [now]) when the last notification of this
   kind for this session is at least [spacing] old. A clock that goes backwards
   holds everything back until it catches up (a known quirk of the Python). *)
let due t sid gate now =
  let last =
    Option.value (Sent.find_opt (sid, gate) t.sent) ~default:Float.neg_infinity
  in
  if now -. last < spacing then (t, false)
  else ({ t with sent = Sent.add (sid, gate) now t.sent }, true)

let one t (s : session) now =
  let a = s.agent and sid = s.id in
  match a.status with
  | None -> (t, None)
  | Some status -> (
      let before = Ids.find_opt sid t.status in
      let t = { t with status = Ids.add sid status t.status } in
      (* Python stores "?" for "never seen": an agent status "?" is first sight too. *)
      match before with
      | None | Some (Other "?") -> (t, None)
      | Some before -> (
          match status with
          | Waiting ->
              let t = { t with idle_at = Ids.remove sid t.idle_at } in
              let question = first_some (truthy a.said) a.waiting_for in
              let changed =
                before <> Waiting || question <> Ids.find_opt sid t.question
              in
              let t =
                if changed then { t with asking = Id_set.add sid t.asking }
                else t
              in
              let t =
                {
                  t with
                  question =
                    (match question with
                    | Some q -> Ids.add sid q t.question
                    | None -> Ids.remove sid t.question);
                }
              in
              if Id_set.mem sid t.asking then
                let t, ok = due t sid Wait now in
                if ok then
                  let kind =
                    if a.waiting_for = Some question_dialog then Event_question
                    else Event_waiting
                  in
                  let detail =
                    first_some (truthy a.said)
                      (first_some (truthy a.waiting_for) (Some "an answer"))
                  in
                  ( { t with asking = Id_set.remove sid t.asking },
                    Some (make_event s kind detail) )
                else (t, None)
              else (t, None)
          | Idle | Shell | Busy | Other _ -> (
              let t = { t with asking = Id_set.remove sid t.asking } in
              match status with
              | Busy | Other _ | Waiting ->
                  ({ t with idle_at = Ids.remove sid t.idle_at }, None)
              | Idle | Shell -> (
                  let t =
                    if before = Busy then
                      { t with idle_at = Ids.add sid now t.idle_at }
                    else t
                  in
                  match Ids.find_opt sid t.idle_at with
                  | None -> (t, None)
                  | Some start ->
                      if now -. start < settle_seconds a.kind then (t, None)
                      else
                        let t, ok = due t sid Done now in
                        if not ok then (t, None)
                        else
                          ( { t with idle_at = Ids.remove sid t.idle_at },
                            Some (make_event s Event_finished a.said) )))))

let changes t ~now sessions =
  let now = Instant.to_seconds now in
  let t, rev_events, alive =
    List.fold_left
      (fun (t, events, alive) (s : session) ->
        let alive = Id_set.add s.id alive in
        let t, event = one t s now in
        (t, (match event with Some e -> e :: events | None -> events), alive))
      (t, [], Id_set.empty) sessions
  in
  let keep id _ = Id_set.mem id alive in
  let t =
    {
      status = Ids.filter keep t.status;
      idle_at = Ids.filter keep t.idle_at;
      asking = Id_set.filter (fun id -> Id_set.mem id alive) t.asking;
      question = Ids.filter keep t.question;
      sent = Sent.filter (fun (id, _) _ -> Id_set.mem id alive) t.sent;
    }
  in
  (List.rev rev_events, t)

(* -------------------------------------------------------------------- wire *)

type wire = {
  title : string;
  body : string;
  id : Session_id.t;
  wire_kind : event_kind;
}

let kind_to_string = function
  | Event_waiting -> "waiting"
  | Event_question -> "question"
  | Event_finished -> "finished"

let kind_text = function
  | Event_waiting -> "is waiting for you"
  | Event_question -> "is waiting for you \xc2\xb7 question"
  | Event_finished -> "finished"

(* str.isspace of Python, over code points *)
let is_space u =
  (u >= 0x09 && u <= 0x0d)
  || (u >= 0x1c && u <= 0x20)
  || u = 0x85 || u = 0xa0 || u = 0x1680
  || (u >= 0x2000 && u <= 0x200a)
  || u = 0x2028 || u = 0x2029 || u = 0x202f || u = 0x205f || u = 0x3000

let code_points s =
  let acc = ref [] in
  Uutf.String.fold_utf_8
    (fun () _ c ->
      match c with
      | `Uchar u -> acc := Uchar.to_int u :: !acc
      | `Malformed _ -> acc := 0xfffd :: !acc)
    () s;
  List.rev !acc

let encode cps =
  let b = Buffer.create 64 in
  List.iter (fun c -> Buffer.add_utf_8_uchar b (Uchar.of_int c)) cps;
  Buffer.contents b

let clip text n =
  (* " ".join(text.split()) *)
  let words, current =
    List.fold_left
      (fun (words, current) c ->
        if is_space c then
          ((if current = [] then words else List.rev current :: words), [])
        else (words, c :: current))
      ([], []) (code_points text)
  in
  let words = if current = [] then words else List.rev current :: words in
  let cps =
    List.concat
      (List.rev words |> List.mapi (fun i w -> if i = 0 then w else 0x20 :: w))
  in
  if List.length cps <= n then encode cps
  else encode (List.filteri (fun i _ -> i < n - 1) cps @ [ 0x2026 ])

let minimal (e : event) =
  {
    title = clip e.label title_max;
    body = kind_text e.kind;
    id = e.id;
    wire_kind = e.kind;
  }

let detailed (e : event) =
  let head =
    if e.kind = Event_finished then "finished" else "is waiting for you"
  in
  {
    title = clip (Printf.sprintf "%s (%s)" e.full_label e.type_name) title_max;
    body =
      clip
        (match truthy e.detail with
        | Some d -> Printf.sprintf "%s \xc2\xb7 %s" head d
        | None -> head)
        body_max;
    id = e.id;
    wire_kind = e.kind;
  }

let message e ~detail = if detail then detailed e else minimal e

let wire_to_yojson w =
  `Assoc
    [
      ("title", `String w.title);
      ("body", `String w.body);
      ("id", `String (Session_id.to_string w.id));
      ("kind", `String (kind_to_string w.wire_kind));
    ]
