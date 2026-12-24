(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type object_kind = Request | Issue | Pipeline

type target =
  | Github of { host : string; owner : string; repo : string; number : int; object_kind : object_kind }
  | Gitlab of { host : string; project : string; number : int; object_kind : object_kind }

let alnum = function 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' -> true | _ -> false

let segment value =
  value <> "" && value <> "." && value <> ".." && String.length value <= 255
  && String.for_all (fun c -> alnum c || c = '_' || c = '-' || c = '.') value

let valid_host host =
  host = String.lowercase_ascii host && String.length host <= 253
  && List.for_all
       (fun label ->
         String.length label > 0 && String.length label <= 63
         && alnum label.[0] && alnum label.[String.length label - 1]
         && String.for_all (fun c -> alnum c || c = '-') label)
       (String.split_on_char '.' host)

let github ?(object_kind = Request) ~host ~owner ~repo number =
  if valid_host host && segment owner && segment repo && number > 0 then
    Some (Github { host; owner; repo; number; object_kind })
  else None

let gitlab ?(object_kind = Request) ~host ~project number =
  let parts = String.split_on_char '/' project in
  if valid_host host && List.length parts >= 2 && List.for_all segment parts && number > 0
  then Some (Gitlab { host; project; number; object_kind })
  else None

type kind = Comment | Transition of string
type event = { stream : string; id : string; at : Ptime.t; kind : kind; url : string }
type snapshot = {
  state : string;
  title : string option;
  events : event list;
  signals : Mesh_forge_signals.t;
}
type error = Failed_read | Incomplete_read | Invalid_response

type executor =
  meth:string -> url:string -> headers:(string * string) list ->
  body:string option -> (string, string) result

let ( let* ) = Result.bind
let field name = function `Assoc xs -> List.assoc_opt name xs | _ -> None
let string name json = match field name json with Some (`String s) -> Some s | _ -> None
let required value = Option.to_result ~none:Invalid_response value

let id json =
  match field "id" json with
  | Some (`Int i) when i > 0 -> Ok (string_of_int i)
  | Some (`Intlit s) when String.length s <= 20 -> (
      match Int64.of_string_opt s with
      | Some i when i > 0L && Int64.to_string i = s -> Ok s
      | _ -> Error Invalid_response)
  | _ -> Error Invalid_response

let event ~stream ~time ~kind ~url json =
  let* id = id json in
  let* time = required (string time json) in
  match Ptime.of_rfc3339 time with
  | Ok (at, _, consumed) when consumed = String.length time ->
      Ok (Some { stream; id; at; kind; url = url id })
  | _ -> Error Invalid_response

let traverse read input =
  let rec loop acc = function
    | [] -> Ok (List.rev acc)
    | item :: rest ->
        let* output = read item in
        loop (List.rev_append output acc) rest
  in
  loop [] input

let one parse json = Result.map Option.to_list (parse json)
let list = function `List items -> Ok items | _ -> Error Invalid_response

let parse_body body =
  try Ok (Yojson.Safe.from_string body) with Yojson.Json_error _ -> Error "Invalid JSON"

let page_size = 100
let page_limit = 100

let pages ?(items = list) ?(query = "") get path parse =
  let rec loop acc page =
    if page > page_limit then Error Incomplete_read
    else
      let* json = get (Printf.sprintf "%s?%sper_page=%d&page=%d" path query page_size page) in
      let* items = items json in
      let* events = traverse parse items in
      let acc = List.rev_append events acc in
      if List.length items < page_size then Ok (List.rev acc) else loop acc (page + 1)
  in
  loop [] 1

let comment stream page anchor =
  one (event ~stream ~time:"created_at" ~kind:Comment ~url:(fun id -> page ^ anchor ^ id))

let transition ~stream ~page allowed =
  one (fun json ->
      match string "event" json with
      | None -> Error Invalid_response
      | Some name when List.mem name allowed ->
          event ~stream ~time:"created_at" ~kind:(Transition name) ~url:(fun _ -> page) json
      | Some _ -> Ok None)

let order a b =
  match Ptime.compare a.at b.at with
  | 0 -> compare (a.stream, a.id) (b.stream, b.id)
  | n -> n

let display target =
  match target with
  | Github { host; owner; repo; number; object_kind } ->
      let label, path = match object_kind with
        | Request -> "", "pull"
        | Issue -> " issue", "issues"
        | Pipeline -> " workflow run", "actions/runs"
      in
      (Printf.sprintf "%s/%s%s #%d" owner repo label number,
       Printf.sprintf "https://%s/%s/%s/%s/%d" host owner repo path number)
  | Gitlab { host; project; number; object_kind } ->
      let label, path = match object_kind with
        | Request -> "", "merge_requests"
        | Issue -> " issue", "issues"
        | Pipeline -> " pipeline", "pipelines"
      in
      (Printf.sprintf "%s%s #%d" project label number,
       Printf.sprintf "https://%s/%s/-/%s/%d" host project path number)

let title json =
  match string "title" json with
  | Some s when String.length s <= 1024 && String.trim s <> ""
                && String.is_valid_utf_8 s
                && String.for_all (fun c -> c >= ' ' && c <> '\127') s -> Some s
  | _ -> None

let finish ?(normalize = Fun.id) ~title ~signals state events =
  let seen = Hashtbl.create 32 in
  let* unique =
    traverse
      (fun e ->
        let key = (e.stream, e.id) in
        match Hashtbl.find_opt seen key with
        | None -> Hashtbl.add seen key e; Ok [ e ]
        | Some original when original = e -> Ok []
        | Some _ -> Error Invalid_response)
      events
  in
  Ok { state; title; events = List.sort order (normalize unique); signals }

module Signals = Mesh_forge_signals

let sha value =
  let valid = function '0' .. '9' | 'a' .. 'f' -> true | _ -> false in
  String.length value = 40 && String.for_all valid value

let valid_value check = function Some value when check value -> Some value | _ -> None

let github_head json =
  Option.bind (field "head" json) (string "sha") |> valid_value sha

let branch value =
  String.length value > 0 && String.length value <= 1024
  && String.is_valid_utf_8 value
  && String.for_all (fun c -> c >= ' ' && c <> '\127') value

let sample ~id value message = { Signals.id; value; message }

let optional stream = function
  | Ok items when List.length items <= Signals.max_samples ->
      (* Conflicting duplicate IDs can occur when a remote list changes
         between pages. Keep the saved snapshot in that case. *)
      let sorted = List.sort_uniq compare items in
      let ids = List.map (fun (item : Signals.sample) -> item.id) sorted in
      if List.length ids = List.length (List.sort_uniq String.compare ids)
      then [ stream, sorted ] else []
  | _ -> []

let request_signals ~page ~head ~target =
  let singleton stream id message =
    Option.fold ~none:[] ~some:(fun value -> [ stream, [ sample ~id value (Some message) ] ])
  in
  singleton Signals.Head "head" ("Head commit changed: " ^ page) head
  @ singleton Signals.Target "target" ("Target branch changed: " ^ page)
      (valid_value branch target)

let listed_read get ~query path field_name =
  let expected = ref None in
  let items json =
    match field "total_count" json, field field_name json with
    | Some (`Int count), Some (`List items)
      when count >= 0 && count <= 1000 && List.length items <= page_size
        && (Option.is_none !expected || !expected = Some count) ->
        expected := Some count;
        Ok items
    | _ -> Error Invalid_response
  in
  let* rows = pages ~items ~query get path (fun json -> Ok [ json ]) in
  let* ids = traverse (fun row -> Result.map (fun id -> [ id ]) (id row)) rows in
  if !expected = Some (List.length ids)
     && List.length ids = List.length (List.sort_uniq String.compare ids)
  then Ok rows else Error Incomplete_read

let github_workflows get ~head ~page ~number ~base_repo =
  let matches_pr json =
    match field "number" json with
    | Some (`Int pr) when pr = number ->
        (match base_repo, field "base" json with
         | Some repo, Some base ->
             Option.bind (field "repo" base) (fun json -> Result.to_option (id json)) = Some repo
         | _ -> false)
    | _ -> false
  in
  let parse json =
    let* id = id json in
    let* () = if string "head_sha" json = Some head then Ok () else Error Invalid_response in
    let* belongs =
      match field "pull_requests" json with
      | Some (`List []) | None -> Ok (string "event" json = Some "push")
      | Some (`List associations) -> Ok (List.exists matches_pr associations)
      | _ -> Error Invalid_response
    in
    if not belongs then Ok []
    else
      let* attempt =
        match field "run_attempt" json with
        | Some (`Int n) when n > 0 -> Ok (string_of_int n)
        | None | Some `Null -> Ok "1"
        | _ -> Error Invalid_response
      in
      let state result = attempt ^ ":" ^ result in
      match string "status" json, string "conclusion" json with
      | Some "completed", Some
          (("success" | "failure" | "neutral" | "cancelled" | "skipped" |
            "timed_out" | "action_required" | "stale" | "startup_failure") as result) ->
          Ok [ sample ~id (state result)
            (Some ("Workflow run " ^ id ^ " " ^ result ^ ": " ^ page)) ]
      | Some ("queued" | "in_progress" | "requested" | "waiting" | "pending"), _ ->
          Ok [ sample ~id (state "pending") None ]
      | _ -> Error Invalid_response
  in
  optional Signals.Github_workflows
    (let* rows = listed_read get ~query:("head_sha=" ^ head ^ "&") "/actions/runs" "workflow_runs" in
     traverse parse rows)

let gitlab_pipelines get ~mr ~page =
  let items json =
    let* items = list json in
    if List.length items <= page_size then Ok items else Error Invalid_response
  in
  let parse json =
    let* id = id json in
    match string "status" json with
    | Some (("success" | "failed" | "canceled" | "skipped") as result) ->
        Ok [ sample ~id result (Some ("Pipeline " ^ id ^ " " ^ result ^ ": " ^ page)) ]
    | Some ("created" | "waiting_for_resource" | "preparing" | "pending" |
            "running" | "scheduled" | "manual") ->
        Ok [ sample ~id "pending" None ]
    | _ -> Error Invalid_response
  in
  optional Signals.Gitlab_pipelines (pages ~items get (mr ^ "/pipelines") parse)

let gitlab_approvals get ~mr ~page =
  let parse json =
    let* user = required (field "user" json) in
    let* id = id user in
    let value =
      match string "approved_at" json with
      | Some time when String.length time <= 64 ->
          (match Ptime.of_rfc3339 time with
           | Ok (at, _, consumed) when consumed = String.length time ->
               Ptime.to_rfc3339 ~tz_offset_s:0 ~frac_s:6 at
           | _ -> "approved")
      | _ -> "approved"
    in
    Ok [ sample ~id value (Some ("Request approved: " ^ page)) ]
  in
  let response =
    let* json = get (mr ^ "/approvals") in
    let* approved = required (field "approved_by" json) in
    let* items = list approved in
    traverse parse items
  in
  optional Signals.Gitlab_approvals response

let combine_merge_events transitions =
  let rec combine acc = function
    | ({ kind = Transition "merged"; _ } as merged)
      :: { kind = Transition "closed"; at; _ } :: rest
      when Ptime.equal merged.at at -> combine (merged :: acc) rest
    | e :: rest -> combine (e :: acc) rest
    | [] -> List.rev acc
  in
  combine [] transitions

let github_get ~host ~owner ~repo ~token execute path =
  let api_url = if host = "github.com" then Ocaml_github.default_api_url
    else "https://" ^ host ^ "/api/v3" in
  let cfg = { Ocaml_github.api_url; owner; repo; token } in
  let http = Ocaml_github.(reader (of_request execute)) in
  Ocaml_github.(run_read http (Op.read cfg ~path ~decode:parse_body))
  |> Result.map_error (fun _ -> Failed_read)

let gitlab_get ~host ~project ~token execute path =
  let cfg = { Ocaml_gitlab.base_url = "https://" ^ host; project; token } in
  let http = Ocaml_gitlab.(reader (of_request execute)) in
  Ocaml_gitlab.(run_read http (Op.read cfg ~path ~decode:parse_body))
  |> Result.map_error (fun _ -> Failed_read)

let read_github ~host ~owner ~repo ~number ~token ~optional_execute execute =
  let optional_get = github_get ~host ~owner ~repo ~token optional_execute in
  let get = github_get ~host ~owner ~repo ~token execute in
  let pull = Printf.sprintf "/pulls/%d" number in
  let issue = Printf.sprintf "/issues/%d" number in
  let page = snd (display (Github { host; owner; repo; number; object_kind = Request })) in
  let* pr = get pull in
  let* state =
    match (string "state" pr, field "merged" pr) with
    | Some "open", Some (`Bool false) -> Ok "open"
    | Some "closed", Some (`Bool false) -> Ok "closed"
    | Some "closed", Some (`Bool true) -> Ok "merged"
    | _ -> Error Invalid_response
  in
  let* discussion = pages get (issue ^ "/comments") (comment "issue-comment" page "#issuecomment-") in
  let* inline = pages get (pull ^ "/comments") (comment "review-comment" page "#discussion_r") in
  let review =
    one (fun json ->
        match (string "state" json, string "body" json) with
        | Some "PENDING", _ | _, (None | Some "") -> Ok None
        | _, Some _ ->
            event ~stream:"review" ~time:"submitted_at" ~kind:Comment
              ~url:(fun id -> page ^ "#pullrequestreview-" ^ id) json)
  in
  let* raw_reviews = pages get (pull ^ "/reviews") (fun json -> Ok [ json ]) in
  let* reviews = traverse review raw_reviews in
  let* transitions =
    pages get (issue ^ "/events")
      (transition ~stream:"issue-event" ~page
         [ "closed"; "reopened"; "merged"; "ready_for_review"; "convert_to_draft" ])
  in
  let approvals =
    traverse
      (fun json ->
        if string "state" json = Some "APPROVED" then
          let* id = id json in
          Ok [ sample ~id "approved" (Some ("Request approved: " ^ page ^ "#pullrequestreview-" ^ id)) ]
        else Ok [])
      raw_reviews
    |> optional Signals.Github_approvals
  in
  let head = github_head pr in
  let base = field "base" pr in
  let target_branch = Option.bind base (string "ref") in
  let base_repo =
    Option.bind (Option.bind base (field "repo")) (fun json -> Result.to_option (id json))
  in
  let workflows =
    Option.fold ~none:[]
      ~some:(fun head -> github_workflows optional_get ~head ~page ~number ~base_repo) head
  in
  let signals = request_signals ~page ~head ~target:target_branch @ approvals @ workflows in
  finish ~normalize:combine_merge_events ~title:(title pr) ~signals state
    (discussion @ inline @ reviews @ transitions)

let read_gitlab ~host ~project ~number ~token ~optional_execute execute =
  let optional_get = gitlab_get ~host ~project ~token optional_execute in
  let get = gitlab_get ~host ~project ~token execute in
  let mr = Printf.sprintf "/merge_requests/%d" number in
  let page = snd (display (Gitlab { host; project; number; object_kind = Request })) in
  let* data = get mr in
  let* state = required (string "state" data) in
  let notes json =
    let* notes = match field "notes" json with Some j -> list j | _ -> Error Invalid_response in
    traverse
      (fun note ->
        match field "system" note with
        | Some (`Bool true) -> Ok []
        | Some (`Bool false) -> comment "mr-note" page "#note_" note
        | _ -> Error Invalid_response)
      notes
  in
  let* comments = pages get (mr ^ "/discussions") notes in
  let state_event =
    one (fun json ->
        match string "state" json with
        | Some (("closed" | "reopened" | "merged" | "opened" | "locked") as state) ->
            event ~stream:"mr-state" ~time:"created_at" ~kind:(Transition state)
              ~url:(fun _ -> page) json
        | _ -> Error Invalid_response)
  in
  let* transitions = pages get (mr ^ "/resource_state_events") state_event in
  let head = valid_value sha (string "sha" data) in
  let approvals = gitlab_approvals optional_get ~mr ~page in
  let pipelines = gitlab_pipelines optional_get ~mr ~page in
  let signals =
    request_signals ~page ~head ~target:(string "target_branch" data) @ approvals @ pipelines
  in
  finish ~title:(title data) ~signals state (comments @ transitions)

let read_issue ~github ~get ~number ~page =
  let issue = Printf.sprintf "/issues/%d" number in
  let* data = get issue in
  let number_key = if github then "number" else "iid" in
  let* () = if field number_key data = Some (`Int number) then Ok () else Error Invalid_response in
  let issue_pages path parse =
    let items json =
      let* rows = list json in
      if List.length rows <= page_size then Ok rows else Error Invalid_response
    in
    pages ~items get path parse
  in
  let* state = match github, string "state" data with
    | true, Some ("open" | "closed" as state) when field "pull_request" data = None -> Ok state
    | false, Some ("opened" | "closed" as state) -> Ok state
    | _ -> Error Invalid_response
  in
  let* comments =
    if github then issue_pages (issue ^ "/comments") (comment "issue-comment" page "#issuecomment-")
    else
      issue_pages (issue ^ "/notes") (fun json ->
        match field "system" json with
        | Some (`Bool true) -> Ok []
        | Some (`Bool false) -> comment "issue-note" page "#note_" json
        | _ -> Error Invalid_response)
  in
  let* transitions =
    if github then issue_pages (issue ^ "/events")
      (transition ~stream:"issue-state" ~page [ "closed"; "reopened" ])
    else issue_pages (issue ^ "/resource_state_events")
      (one (fun json ->
         match string "state" json with
         | Some ("closed" | "reopened" | "opened" as state) ->
             event ~stream:"issue-state" ~time:"created_at" ~kind:(Transition state)
               ~url:(fun _ -> page) json
         | _ -> Error Invalid_response))
  in
  finish ~title:(title data) ~signals:[] state (comments @ transitions)

let read_pipeline ~github ~get ~number ~page =
  let path = (if github then "/actions/runs/" else "/pipelines/") ^ string_of_int number in
  let* data = get path in
  let* actual = id data in
  let* () = if actual = string_of_int number then Ok () else Error Invalid_response in
  let* status = required (string "status" data) in
  let* value, message =
    if github then
      let* attempt = match field "run_attempt" data with
        | Some (`Int n) when n > 0 -> Ok (string_of_int n)
        | _ -> Error Invalid_response in
      let* result = match status, field "conclusion" data with
        | "completed", Some (`String (("success" | "failure" | "neutral" | "cancelled" | "skipped" |
            "timed_out" | "action_required" | "stale" | "startup_failure") as conclusion)) -> Ok conclusion
        | ("queued" | "in_progress" | "requested" | "waiting" | "pending"), (None | Some `Null) -> Ok status
        | _ -> Error Invalid_response in
      Ok (attempt ^ ":" ^ status ^ ":" ^ result,
        "Workflow run attempt " ^ attempt ^ " " ^ result ^ ": " ^ page)
    else
      match status with
      | "created" | "waiting_for_resource" | "preparing" | "pending" | "running" |
        "scheduled" | "manual" | "success" | "failed" | "canceled" | "skipped" ->
          Ok (status, "Pipeline " ^ status ^ ": " ^ page)
      | _ -> Error Invalid_response
  in
  finish ~title:(title data) ~signals:[ Signals.Standalone_ci, [ sample ~id:actual value (Some message) ] ] status []

let read ?optional_execute target ~token execute =
  let scoped execute ~meth ~url ~headers ~body =
    if meth <> "GET" || body <> None then Error "Read required"
    else execute ~meth ~url ~headers ~body
  in
  let optional_execute = scoped (Option.value ~default:execute optional_execute) in
  let execute = scoped execute in
  match target with
  | Github { host; owner; repo; number; object_kind = Request } ->
      read_github ~host ~owner ~repo ~number ~token ~optional_execute execute
  | Gitlab { host; project; number; object_kind = Request } ->
      read_gitlab ~host ~project ~number ~token ~optional_execute execute
  | Github { host; owner; repo; number; object_kind = Issue } ->
      read_issue ~github:true ~get:(github_get ~host ~owner ~repo ~token execute)
        ~number ~page:(snd (display target))
  | Github { host; owner; repo; number; object_kind = Pipeline } ->
      read_pipeline ~github:true ~get:(github_get ~host ~owner ~repo ~token execute)
        ~number ~page:(snd (display target))
  | Gitlab { host; project; number; object_kind = Issue } ->
      read_issue ~github:false ~get:(gitlab_get ~host ~project ~token execute)
        ~number ~page:(snd (display target))
  | Gitlab { host; project; number; object_kind = Pipeline } ->
      read_pipeline ~github:false ~get:(gitlab_get ~host ~project ~token execute)
        ~number ~page:(snd (display target))

let parts = function
  | Github { host; owner; repo; number; _ } -> (host, owner ^ "/" ^ repo, number)
  | Gitlab { host; project; number; _ } -> (host, project, number)
