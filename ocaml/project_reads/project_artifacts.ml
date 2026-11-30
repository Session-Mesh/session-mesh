(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Project_native

type json = Pyjson.json

let request_bytes = 24576
let output_bytes = Cli_runner.output_bytes
let reply_bytes = output_bytes + 4096

let schema : json =
  `Assoc
    [
      ("id", `String "https://github.com/mathiasbourgoin/roster/schema/artifact-observation/v1");
      ("digest", `String "9f387ff919be0af0de07d2f44084c3a99c5ceb818ae224c232e3aaf2d33d45bb");
    ]

type request =
  | Listing of { cursor : Token.t option }
  | Reading of { reference : Token.t; cursor : Token.t option }

type query = { context : context; mission : Identifier.t option; request : request }
type query_error = Fields | Identity | Boot | Revision | Kind | Mission | Token | Reference

let allowed =
  [ "boot"; "machine_id"; "project_id"; "source_id"; "revision"; "kind"; "roadmap_task_id"; "ref"; "cursor" ]

let query_of_json (value : json) =
  match value with
  | `Assoc fields -> (
      let get key = List.assoc_opt key fields in
      let value_or_null key = Option.value (get key) ~default:`Null in
      if List.exists (fun (key, _) -> not (List.mem key allowed)) fields then Error Fields
      else if
        not
          (List.for_all
             (fun key -> Option.is_some (Identifier.of_json (value_or_null key)))
             [ "machine_id"; "project_id"; "source_id" ])
      then Error Identity
      else if Option.is_none (Boot.of_json (value_or_null "boot")) then Error Boot
      else if Option.is_none (Revision.of_json (value_or_null "revision")) then Error Revision
      else
        let reading =
          match value_or_null "kind" with
          | `String "artifact-list" -> Some false
          | `String "artifact-read" -> Some true
          | _ -> None
        in
        match reading with
        | None -> Error Kind
        | Some reading -> (
            let mission = Option.map (fun v -> Identifier.of_json v) (get "roadmap_task_id") in
            if mission = Some None then Error Mission
            else
              let token key max = Option.map (fun v -> Token.of_json ~max v) (get key) in
              match (token "ref" 4096, token "cursor" 8192) with
              | Some None, _ | _, Some None -> Error Token
              | reference, cursor -> (
                  let reference = Option.join reference and cursor = Option.join cursor in
                  match (reading, reference) with
                  | true, Some reference -> (
                      match context_of_object value with
                      | Some context -> Ok { context; mission = Option.join mission; request = Reading { reference; cursor } }
                      | None -> Error Identity)
                  | false, None -> (
                      match context_of_object value with
                      | Some context -> Ok { context; mission = Option.join mission; request = Listing { cursor } }
                      | None -> Error Identity)
                  | _ -> Error Reference)))
  | _ -> Error Fields

module Source_root = struct
  type t = string

  (* pathlib.PurePosixPath: two leading slashes are kept, three or more are one;
     empty and "." components vanish; the text never ends with a slash. *)
  let normalise text =
    let n = String.length text in
    let lead = ref 0 in
    while !lead < n && text.[!lead] = '/' do incr lead done;
    let parts =
      List.filter (fun p -> p <> "" && p <> ".") (String.split_on_char '/' (String.sub text !lead (n - !lead)))
    in
    ((if !lead = 2 then "//" else "/"), parts)

  let of_string text =
    if text = "" || text.[0] <> '/' || String.contains text '\000' then Error (Refusal.v Refused Unsafe_source)
    else
      let lead, parts = normalise text in
      if List.mem ".." parts then Error (Refusal.v Refused Unsafe_source)
      else
        let rec prefixes acc current = function
          | [] -> List.rev acc
          | part :: rest ->
              let next = if current = lead then lead ^ part else current ^ "/" ^ part in
              prefixes (next :: acc) next rest
        in
        let rec check = function
          | [] -> Ok ()
          | path :: rest -> (
              match Unix.lstat path with
              | { Unix.st_kind = S_DIR; _ } -> check rest
              | _ -> Error (Refusal.v Refused Unsafe_source)
              | exception Unix.Unix_error _ -> Error (Refusal.v Unavailable Source_unavailable))
        in
        Result.map
          (fun () -> lead ^ String.concat "/" parts)
          (check (lead :: prefixes [] lead parts))

  let child root names = of_string (String.concat "/" (root :: names))
end

let producer_source root (task : Slug.t option) : json =
  let task = match task with Some t -> `String (t :> string) | None -> `Null in
  let wire = Pyjson.wire (`List [ `String "artifact-source/v1"; `String root; `String "task"; task ]) in
  `Assoc
    [
      ("id", `String Digestif.SHA256.(to_hex (digest_string wire)));
      ("scope", `String "task");
      ("task", task);
    ]

type t = {
  host : host;
  cli : Cli_runner.t;
  getenv : string -> string option;
  sleep : float -> unit;
  with_timeout : 'a. float -> (unit -> 'a) -> ('a, unit) result;
  deadline : float;
  mutable active : int;
}

let create ~host ~cli ~getenv ~clock ?(deadline = 30.) () =
  {
    host;
    cli;
    getenv;
    sleep = (fun s -> Eio.Time.sleep clock s);
    with_timeout =
      (fun s f ->
        match Eio.Time.with_timeout clock s (fun () -> Ok (f ())) with
        | Ok v -> Ok v
        | Error `Timeout -> Error ());
    deadline;
    active = 0;
  }

type outcome = Artifact of json | Refused of Refusal.t | Http_error of host_error

let refuse status code = raise (Refuse (Refusal.v status code))
let neq a b = not (Pyjson.equal a b)
let str s : json = `String s

let run t executable args =
  match t.cli.run ~allow_list:false ~executable args with Ok v -> v | Error r -> raise (Refuse r)

let scope t (c : context) =
  let project = settings t.host c (`Assoc [ ("kind", str "project") ]) in
  let source_ids () = Pyjson.get_or_null (Pyjson.get_or_null project "plan") "source_ids" in
  if
    neq (Pyjson.get_or_null project "kind") (str "project")
    || (not (Pyjson.is_object (Pyjson.get_or_null project "plan")))
    || (match source_ids () with `List _ -> false | _ -> true)
    || not (List.exists (Pyjson.equal (str (c.source_id :> string))) (Pyjson.iterate (source_ids ())))
  then refuse Refused Source_disabled;
  let settings = settings t.host c (`Assoc [ ("kind", str "source"); ("source_id", str (c.source_id :> string)) ]) in
  let source = Pyjson.get_obj_default settings "source" in
  if
    neq (Pyjson.get_or_null settings "kind") (str "source")
    || neq (Pyjson.get_or_null source "id") (str (c.source_id :> string))
    || neq (Pyjson.get_or_null source "kind") (str "roster")
  then refuse Refused Unknown_source;
  let selector = Pyjson.get_or_null source "selector" in
  if
    (not (Pyjson.is_object selector))
    || not (List.exists (Pyjson.equal (Pyjson.get_or_null selector "kind")) [ str "board"; str "pipeline" ])
  then refuse Unsupported Artifact_selector_unavailable;
  selector

let root_of = function
  | `String s -> ( match Source_root.of_string s with Ok r -> r | Error r -> raise (Refuse r))
  | _ -> refuse Refused Unsafe_source

let board t selector (q : query) =
  let mission = match q.mission with Some m -> m | None -> refuse Refused Roadmap_task_required in
  let root = root_of (Pyjson.get_or_null selector "path") in
  let view =
    run t (t.getenv "MESH_PROJECT_ROSTER_CLI") [ "view"; (root :> string); "--events"; "0"; "--task"; (mission :> string) ]
  in
  let ids () = List.map (fun task -> Pyjson.get_or_null task "id") (Pyjson.iterate (Option.value (Pyjson.get view "tasks") ~default:(`List []))) in
  if
    (not (Pyjson.is_one (Pyjson.get_or_null view "schema_version")))
    || neq (Pyjson.get_or_null view "kind") (str "roster-roadmap-view")
    || (not (Pyjson.is_string (Pyjson.get_or_null view "version")))
    || not (Pyjson.equal (`List (ids ())) (`List [ str (mission :> string) ]))
  then refuse Refused Roadmap_task_unavailable;
  match (Source_root.child root [ "tasks"; (mission :> string) ], Pyjson.get_or_null view "version") with
  | Ok task_root, `String version -> (task_root, version)
  | Error r, _ -> raise (Refuse r)
  | Ok _, _ -> raise Pyjson.Shape

let artifact value kind root task =
  if
    (not (Pyjson.is_one (Pyjson.get_or_null value "schema_version")))
    || neq (Pyjson.get_or_null value "kind") (str kind)
    || neq (Pyjson.get_or_null value "schema") schema
    || neq (Pyjson.get_or_null value "source") (producer_source root task)
    || not (Pyjson.is_object (Pyjson.get_or_null value "data"))
  then refuse Failed Producer_context_mismatch;
  value

let optional_task_args = function Some (task : Slug.t) -> [ "--task"; (task :> string) ] | None -> []

let discover t executable root task reference =
  let rec scan cursor remaining =
    if remaining = 0 then refuse Failed Producer_output_limit;
    let args =
      [ "artifact-list"; "--root"; (root : Source_root.t :> string); "--scope"; "task" ]
      @ optional_task_args task @ [ "--limit"; "25" ]
      @ (match cursor with Some c when c <> "" -> [ "--cursor"; c ] | _ -> [])
    in
    let page = artifact (run t executable args) "artifact-list" root task in
    let data = Pyjson.get_or_null page "data" in
    let found =
      List.find_map
        (fun item ->
          if Pyjson.equal (Pyjson.get_or_null (Pyjson.get_obj_default item "body") "ref") (str (reference : Token.t :> string))
          then Some item
          else None)
        (Pyjson.iterate (Option.value (Pyjson.get data "items") ~default:(`List [])))
    in
    match found with
    | Some item -> (
        match Pyjson.get_or_null item "task" with
        | `String selected when Slug.of_string selected <> None
                                && (match task with None -> true | Some t -> String.equal selected (t :> string)) ->
            Option.get (Slug.of_string selected)
        | _ -> refuse Failed Producer_context_mismatch)
    | None -> (
        let next = Pyjson.get_or_null data "next_cursor" in
        if not (Pyjson.truthy next) then refuse Refused Stale_reference;
        match next with
        | `String s when Some s <> cursor && Pyjson.code_points s <= 8192 -> scan (Some s) (remaining - 1)
        | _ -> refuse Failed Producer_invalid)
  in
  scan None 5601

let capability_ok caps =
  Pyjson.is_one (Pyjson.get_or_null caps "schema_version")
  && Pyjson.equal (Pyjson.get_or_null caps "kind") (str "artifact-capabilities")
  && Pyjson.equal (Pyjson.get_or_null caps "schema") schema
  && Pyjson.get_or_null caps "source" = `Null
  && Pyjson.is_one (Pyjson.get_or_null (Pyjson.get_obj_default caps "data") "reference_version")
  && Pyjson.is_one (Pyjson.get_or_null (Pyjson.get_obj_default caps "data") "cursor_version")

let collect t (q : query) =
  let c = q.context in
  let selector = scope t c in
  let root, task, board_version =
    if Pyjson.equal (Pyjson.get_or_null selector "kind") (str "board") then
      let root, version = board t selector q in
      (root, None, Some version)
    else begin
      if q.mission <> None then refuse Refused Selector_mismatch;
      let root = root_of (Pyjson.get_or_null selector "root") in
      match Pyjson.get_or_null selector "task" with
      | `String s -> (
          match Slug.of_string s with
          | Some slug -> (root, Some slug, None)
          | None -> refuse Refused Selector_mismatch)
      | _ -> refuse Refused Selector_mismatch
    end
  in
  let executable = t.getenv "MESH_PROJECT_ROSTER_PIPELINE_CLI" in
  let caps =
    match t.cli.run ~allow_list:false ~executable [ "artifact-capabilities" ] with
    | Ok v -> v
    | Error { Refusal.code = Producer_refused; _ } -> refuse Unsupported Artifact_capability_unavailable
    | Error r -> raise (Refuse r)
  in
  if not (capability_ok caps) then refuse Unsupported Artifact_capability_unavailable;
  let kind, cursor =
    match q.request with
    | Reading { cursor; _ } -> ("artifact-read", cursor)
    | Listing { cursor } -> ("artifact-list", cursor)
  in
  let task =
    match q.request with
    | Reading { reference; _ } -> Some (discover t executable root task reference)
    | Listing _ -> task
  in
  let args =
    [ kind; "--root"; (root :> string); "--scope"; "task" ]
    @ optional_task_args task
    @ (match q.request with
      | Reading { reference; _ } -> [ "--ref"; (reference :> string); "--page-bytes"; "131072" ]
      | Listing _ -> [ "--limit"; "25" ])
    @ match cursor with Some c -> [ "--cursor"; (c :> string) ] | None -> []
  in
  let result =
    artifact (run t executable args) (match q.request with Reading _ -> "artifact-page" | Listing _ -> "artifact-list") root task
  in
  if neq (scope t c) selector then refuse Stale Context_changed;
  (match board_version with
  | Some version when snd (board t selector q) <> version -> refuse Stale Roadmap_changed
  | _ -> ());
  result

type watched = Finished of (json, exn) result | Closed

let request t (q : query) ~disconnected =
  if t.active >= 2 then Refused (Refusal.v Busy Reader_capacity)
  else begin
    t.active <- t.active + 1;
    Fun.protect ~finally:(fun () -> t.active <- t.active - 1) @@ fun () ->
    let closed () = match disconnected with Some f -> f () | None -> false in
    let watcher () =
      match disconnected with
      | None -> Eio.Fiber.await_cancel ()
      | Some closed ->
          while not (closed ()) do t.sleep 0.05 done;
          Closed
    in
    let collected () =
      match collect t q with
      | artifact -> Finished (Ok artifact)
      | exception (Eio.Cancel.Cancelled _ as c) -> raise c
      | exception e -> Finished (Error e)
    in
    match t.with_timeout t.deadline (fun () -> Eio.Fiber.first collected watcher) with
    | Error () -> Refused (Refusal.v Cancelled Reader_deadline)
    | Ok Closed -> Refused (Refusal.v Cancelled Reader_disconnected)
    | Ok (Finished _) when closed () -> Refused (Refusal.v Cancelled Reader_disconnected)
    | Ok (Finished (Ok artifact)) -> Artifact artifact
    | Ok (Finished (Error e)) -> (
        match e with
        | Refuse r -> Refused r
        | Http_failure e -> Http_error e
        | Pyjson.Shape | Eio.Io _ | Unix.Unix_error _ | Stack_overflow | Not_found | Invalid_argument _ | Failure _ ->
            Refused (Refusal.v Failed Reader_invalid)
        | e -> raise e)
  end

let reply (q : query) outcome : json =
  let fields =
    context_fields q.context
    @ (match q.mission with Some m -> [ ("roadmap_task_id", str (m :> string)) ] | None -> [])
    @ [ ("kind", str "mesh-project-artifact-reply"); ("version", `Int 1) ]
  in
  `Assoc
    (fields
    @
    match outcome with
    | Artifact a -> [ ("status", str "ok"); ("artifact", a) ]
    | Refused r -> [ ("status", str (Refusal.status_string r.status)); ("code", str (Refusal.code_string r.code)) ]
    | Http_error _ -> [])

type http_reply = { status : int; content_type : string; cache_control : string option; body : string }

let json_reply wire =
  { status = 200; content_type = "application/json"; cache_control = Some "no-store"; body = wire }

let handle t ~body ~disconnected =
  if String.length body > request_bytes then
    {
      status = 413;
      content_type = "text/plain; charset=utf-8";
      cache_control = None;
      body = Printf.sprintf "Maximum request body size %d exceeded, actual body size %d" request_bytes (String.length body);
    }
  else
    let bad = { status = 400; content_type = "text/plain; charset=utf-8"; cache_control = None; body = "Invalid project request" } in
    match Pyjson.decode_unique ~max_bytes:request_bytes body with
    | Error _ -> bad
    | Ok value -> (
        match query_of_json value with
        | Error _ -> bad
        | Ok q -> (
            match request t q ~disconnected with
            | Http_error e -> { status = e.http_status; content_type = "text/plain; charset=utf-8"; cache_control = None; body = e.text }
            | outcome ->
                let wire = Pyjson.wire (reply q outcome) in
                if String.length wire > reply_bytes then
                  json_reply
                    (Pyjson.wire
                       (reply q (Refused (Refusal.v Failed Result_capacity))))
                else json_reply wire))

let source_id_of_text root task =
  let task = match task with Some t -> `String t | None -> `Null in
  Digestif.SHA256.(
    to_hex (digest_string (Pyjson.wire (`List [ `String "artifact-source/v1"; `String root; `String "task"; task ]))))
