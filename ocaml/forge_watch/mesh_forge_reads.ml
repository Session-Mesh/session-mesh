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
let required value = Option.to_result ~none:Invalid_response value

let event_fields ~stream ~kind ~url id time =
  let* id = id in
  let* time = required time in
  match Ptime.of_rfc3339 time with
  | Ok (at, _, consumed) when consumed = String.length time ->
      Ok (Some { stream; id; at; kind; url = url id })
  | _ -> Error Invalid_response

let signed_id = function
  | Some raw -> (
      match Int64.of_string_opt raw with
      | Some id when id > 0L && Int64.to_string id = raw -> Ok raw
      | _ -> Error Invalid_response)
  | None -> Error Invalid_response

let traverse read input =
  let rec loop acc = function
    | [] -> Ok (List.rev acc)
    | item :: rest ->
        let* output = read item in
        loop (List.rev_append output acc) rest
  in
  loop [] input

let one parse json = Result.map Option.to_list (parse json)
let page_size = 100
let page_limit = 100

let pages ~items get parse =
  let rec loop acc page =
    if page > page_limit then Error Incomplete_read
    else
      let* json = get ~per_page:page_size ~page in
      let* items = items json in
      let* events = traverse parse items in
      let acc = List.rev_append events acc in
      if List.length items < page_size then Ok (List.rev acc) else loop acc (page + 1)
  in
  loop [] 1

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

let title = function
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

let github_head = function
  | `Assoc fields -> (match List.assoc_opt "head" fields with
      | Some (`Assoc head) -> (match List.assoc_opt "sha" head with
          | Some (`String value) when sha value -> Some value
          | _ -> None)
      | _ -> None)
  | _ -> None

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

let bounded_rows rows =
  if List.length rows <= page_size then Ok rows else Error Invalid_response

let github_comment ~stream ~page ~anchor row =
  let* (row : Ocaml_github.Comment.t) = required row in
  Result.map Option.to_list (event_fields ~stream ~kind:Comment
    ~url:(fun id -> page ^ anchor ^ id) (signed_id row.id) row.created_at)

let github_transition ~stream ~page allowed row =
  let* (row : Ocaml_github.Issue.event) = required row in
  match row.event with
  | None -> Error Invalid_response
  | Some name when List.mem name allowed ->
      Result.map Option.to_list (event_fields ~stream ~kind:(Transition name)
        ~url:(fun _ -> page) (signed_id row.id) row.created_at)
  | Some _ -> Ok []

let github_repo_id (base : Ocaml_github.Pull.branch option) =
  Option.bind base (fun base ->
      Option.bind base.repo (fun repo -> Result.to_option (signed_id repo.id)))

let github_workflows get ~head ~page ~number ~base_repo =
  let expected = ref None in
  let items ((envelope : Ocaml_github.Workflow.runs_page), shapes) =
    let count = envelope.total_count in
    if count >= 0 && count <= 1000 && List.length envelope.runs <= page_size
       && List.length envelope.runs = List.length shapes
       && (Option.is_none !expected || !expected = Some count) then (
      expected := Some count;
      Ok (List.combine envelope.runs shapes))
    else Error Invalid_response
  in
  let matches_pr = function
    | Some (pr : Ocaml_github.Workflow.associated_pull) when pr.number = Some number ->
        Option.is_some base_repo && github_repo_id pr.base = base_repo
    | _ -> false
  in
  let parse ((run : Ocaml_github.Workflow.run), { Ocaml_github.Workflow.association_valid; attempt_valid }) =
    let* id = signed_id run.id in
    let* () = if run.head_sha = Some head && association_valid then Ok () else Error Invalid_response in
    let belongs = match run.pull_requests with
      | Some [] | None -> run.event = Some "push"
      | Some associations -> List.exists matches_pr associations in
    if not belongs then Ok []
    else
      let* () = if attempt_valid then Ok () else Error Invalid_response in
      let* attempt = match run.run_attempt with
        | Some n when n > 0 -> Ok (string_of_int n)
        | None -> Ok "1"
        | _ -> Error Invalid_response in
      let state result = attempt ^ ":" ^ result in
      match run.status, run.conclusion with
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
    (let* rows = pages ~items get (fun (row, shape) ->
         Result.map (fun row -> [ row, shape ]) (required row)) in
     let* ids = traverse (fun ((row : Ocaml_github.Workflow.run), _) ->
         Result.map (fun id -> [ id ]) (signed_id row.id)) rows in
     if !expected = Some (List.length ids)
        && List.length ids = List.length (List.sort_uniq String.compare ids)
     then traverse parse rows else Error Incomplete_read)

let gitlab_pipelines get ~page =
  let items rows =
    if List.length rows <= page_size then Ok rows else Error Invalid_response
  in
  let parse row =
    let* (row : Ocaml_gitlab.mr_pipeline) = required row in
    let* id = signed_id row.mp_id in
    match row.mp_status with
    | Some (("success" | "failed" | "canceled" | "skipped") as result) ->
        Ok [ sample ~id result (Some ("Pipeline " ^ id ^ " " ^ result ^ ": " ^ page)) ]
    | Some ("created" | "waiting_for_resource" | "preparing" | "pending" |
            "running" | "scheduled" | "manual") ->
        Ok [ sample ~id "pending" None ]
    | _ -> Error Invalid_response
  in
  optional Signals.Gitlab_pipelines (pages ~items get parse)

let gitlab_approvals response ~page =
  let parse (approval : Ocaml_gitlab.mr_approval) =
    let* id = signed_id approval.ma_user_id in
    let value =
      match approval.ma_approved_at with
      | Some time when String.length time <= 64 ->
          (match Ptime.of_rfc3339 time with
           | Ok (at, _, consumed) when consumed = String.length time ->
               Ptime.to_rfc3339 ~tz_offset_s:0 ~frac_s:6 at
           | _ -> "approved")
      | _ -> "approved"
    in
    Ok [ sample ~id value (Some ("Request approved: " ^ page)) ]
  in
  optional Signals.Gitlab_approvals (let* approvals = response in traverse parse approvals)

let combine_merge_events transitions =
  let rec combine acc = function
    | ({ kind = Transition "merged"; _ } as merged)
      :: { kind = Transition "closed"; at; _ } :: rest
      when Ptime.equal merged.at at -> combine (merged :: acc) rest
    | e :: rest -> combine (e :: acc) rest
    | [] -> List.rev acc
  in
  combine [] transitions

let github_config ~host ~owner ~repo ~token =
  let api_url = if host = "github.com" then Ocaml_github.Config.default_api_url
    else "https://" ^ host ^ "/api/v3" in
  { Ocaml_github.Config.api_url; owner; repo; token }

let gitlab_config ~host ~project ~token =
  { Ocaml_gitlab.base_url = "https://" ^ host; project; token }

let classify_read malformed error =
  if error = malformed then Invalid_response else Failed_read

let github_run execute op =
  let http = Ocaml_github.(reader (of_request execute)) in
  Ocaml_github.run_read http op
  |> Result.map_error (classify_read Ocaml_github.malformed_response_error)

let gitlab_run execute op =
  let http = Ocaml_gitlab.(reader (of_request execute)) in
  Ocaml_gitlab.run_read http op
  |> Result.map_error (classify_read Ocaml_gitlab.malformed_response_error)

let read_github ~host ~owner ~repo ~number ~token ~optional_execute execute =
  let cfg = github_config ~host ~owner ~repo ~token in
  let run execute op = github_run execute op in
  let run_page execute operation ~per_page ~page =
    run execute (operation ~page ~per_page)
  in
  let module Pull = Ocaml_github.Pull in
  let module Issue = Ocaml_github.Issue in
  let page = snd (display (Github { host; owner; repo; number; object_kind = Request })) in
  let* pr = run execute (Pull.get cfg ~number) in
  let* state =
    match pr.state, pr.merged with
    | Some "open", Some false -> Ok "open"
    | Some "closed", Some false -> Ok "closed"
    | Some "closed", Some true -> Ok "merged"
    | _ -> Error Invalid_response
  in
  let* discussion = pages ~items:bounded_rows (run_page execute (Issue.comments_page cfg ~number))
    (github_comment ~stream:"issue-comment" ~page ~anchor:"#issuecomment-") in
  let* inline = pages ~items:bounded_rows (run_page execute (Pull.review_comments_page cfg ~number))
    (github_comment ~stream:"review-comment" ~page ~anchor:"#discussion_r") in
  let* raw_reviews = pages ~items:bounded_rows (run_page execute (Pull.reviews_page cfg ~number))
    (fun row -> Ok (Option.to_list row)) in
  let review (review : Pull.review) =
    match review.state, review.body with
    | Some "PENDING", _ | _, (None | Some "") -> Ok []
    | _, Some _ ->
        Result.map Option.to_list (event_fields ~stream:"review" ~kind:Comment
          ~url:(fun id -> page ^ "#pullrequestreview-" ^ id) (signed_id review.id) review.submitted_at)
  in
  let* reviews = traverse review raw_reviews in
  let* transitions = pages ~items:bounded_rows (run_page execute (Issue.events_page cfg ~number))
    (github_transition ~stream:"issue-event" ~page
       [ "closed"; "reopened"; "merged"; "ready_for_review"; "convert_to_draft" ]) in
  let approvals =
    traverse
      (fun (review : Pull.review) ->
        if review.state = Some "APPROVED" then
          let* id = signed_id review.id in
          Ok [ sample ~id "approved" (Some ("Request approved: " ^ page ^ "#pullrequestreview-" ^ id)) ]
        else Ok [])
      raw_reviews
    |> optional Signals.Github_approvals
  in
  let head = Option.bind pr.head (fun branch -> branch.sha) |> valid_value sha in
  let target_branch = Option.bind pr.base (fun branch -> branch.ref_) in
  let base_repo = github_repo_id pr.base in
  let workflows =
    Option.fold ~none:[]
      ~some:(fun head -> github_workflows (run_page optional_execute (Ocaml_github.Workflow.runs_page_with_shapes cfg ~head_sha:head)) ~head ~page ~number ~base_repo) head
  in
  let signals = request_signals ~page ~head ~target:target_branch @ approvals @ workflows in
  finish ~normalize:combine_merge_events ~title:(title pr.title) ~signals state
    (discussion @ inline @ reviews @ transitions)

let gitlab_note ~stream ~page row =
  let* (note : Ocaml_gitlab.mr_note) = required row in
  match note.mn_system with
  | Some true -> Ok []
  | Some false -> Result.map Option.to_list
      (event_fields ~stream ~kind:Comment ~url:(fun id -> page ^ "#note_" ^ id)
        (signed_id note.mn_id) note.mn_created_at)
  | None -> Error Invalid_response

let gitlab_state_event ~stream ~page allowed =
  one (fun row ->
      let* (row : Ocaml_gitlab.mr_state_event) = required row in
      match row.se_state with
      | Some state when List.mem state allowed ->
          event_fields ~stream ~kind:(Transition state) ~url:(fun _ -> page)
            (signed_id row.se_id) row.se_created_at
      | _ -> Error Invalid_response)

let read_gitlab ~host ~project ~number ~token ~optional_execute execute =
  let cfg = gitlab_config ~host ~project ~token in
  let run = gitlab_run in
  let run_page execute operation ~per_page ~page =
    run execute (operation ~page ~per_page)
  in
  let module MR = Ocaml_gitlab.Merge_request in
  let page = snd (display (Gitlab { host; project; number; object_kind = Request })) in
  let* data = run execute (MR.get cfg ~iid:number) in
  let* state = required data.mw_state in
  let notes row =
    let* (row : Ocaml_gitlab.mr_discussion) = required row in
    let* notes = required row.discussion_notes in
    traverse (gitlab_note ~stream:"mr-note" ~page) notes
  in
  let* comments = pages ~items:Result.ok
    (run_page execute (MR.discussions_page cfg ~iid:number)) notes in
  let* transitions = pages ~items:Result.ok
    (run_page execute (MR.state_events_page cfg ~iid:number))
    (gitlab_state_event ~stream:"mr-state" ~page [ "closed"; "reopened"; "merged"; "opened"; "locked" ]) in
  let head = valid_value sha data.mw_sha in
  let approvals = gitlab_approvals (run optional_execute (MR.approvals cfg ~iid:number)) ~page in
  let pipelines = gitlab_pipelines (run_page optional_execute (MR.pipelines_page cfg ~iid:number)) ~page in
  let signals = request_signals ~page ~head ~target:data.mw_target_branch @ approvals @ pipelines in
  finish ~title:(title data.mw_title) ~signals state (comments @ transitions)

let read_github_issue ~cfg ~execute ~number ~page =
  let* data = github_run execute (Ocaml_github.Issue.get cfg ~number) in
  let* () = if data.number = Some number && not data.pull_request_present
    then Ok () else Error Invalid_response in
  let* state = match data.state with
    | Some ("open" | "closed" as state) -> Ok state
    | _ -> Error Invalid_response in
  let get operation ~per_page ~page = github_run execute (operation cfg ~number ~page ~per_page) in
  let* comments = pages ~items:bounded_rows (get Ocaml_github.Issue.comments_page)
    (github_comment ~stream:"issue-comment" ~page ~anchor:"#issuecomment-") in
  let* transitions = pages ~items:bounded_rows (get Ocaml_github.Issue.events_page)
    (github_transition ~stream:"issue-state" ~page [ "closed"; "reopened" ]) in
  finish ~title:(title data.title) ~signals:[] state (comments @ transitions)

let read_gitlab_issue ~cfg ~execute ~number ~page =
  let module Issue = Ocaml_gitlab.Issue in
  let* data = gitlab_run execute (Issue.get cfg ~iid:number) in
  let* () = if data.iw_iid = Some number then Ok () else Error Invalid_response in
  let* state = match data.iw_state with
    | Some ("opened" | "closed" as state) -> Ok state
    | _ -> Error Invalid_response in
  let get operation ~per_page ~page = gitlab_run execute (operation cfg ~iid:number ~page ~per_page) in
  let* comments = pages ~items:bounded_rows (get Issue.notes_page)
    (gitlab_note ~stream:"issue-note" ~page) in
  let* transitions = pages ~items:bounded_rows (get Issue.state_events_page)
    (gitlab_state_event ~stream:"issue-state" ~page [ "closed"; "reopened"; "opened" ]) in
  finish ~title:(title data.iw_title) ~signals:[] state (comments @ transitions)

let finish_pipeline ~number ~page ~id ~status ~name result =
  let* actual = signed_id id in
  let* () = if actual = string_of_int number then Ok () else Error Invalid_response in
  let* status = required status in
  let* value, message = result status in
  finish ~title:(title name) ~signals:[ Signals.Standalone_ci, [ sample ~id:actual value (Some (message ^ ": " ^ page)) ] ] status []

let read_github_workflow ~cfg ~execute ~number ~page =
  let* data = github_run execute (Ocaml_github.Workflow.get cfg ~run_id:number) in
  finish_pipeline ~number ~page ~id:data.id ~status:data.status ~name:data.title (fun status ->
    let* attempt = match data.run_attempt with
      | Some n when n > 0 -> Ok (string_of_int n)
      | _ -> Error Invalid_response in
    let* result = match status, data.conclusion with
      | "completed", Some (("success" | "failure" | "neutral" | "cancelled" | "skipped" |
          "timed_out" | "action_required" | "stale" | "startup_failure") as conclusion) -> Ok conclusion
      | ("queued" | "in_progress" | "requested" | "waiting" | "pending"), None -> Ok status
      | _ -> Error Invalid_response in
    Ok (attempt ^ ":" ^ status ^ ":" ^ result, "Workflow run attempt " ^ attempt ^ " " ^ result))

let read_gitlab_pipeline ~cfg ~execute ~number ~page =
  let* data = gitlab_run execute (Ocaml_gitlab.Pipeline.get cfg ~id:number) in
  finish_pipeline ~number ~page ~id:data.pd_id ~status:data.pd_status ~name:data.pd_title (function
    | ("created" | "waiting_for_resource" | "preparing" | "pending" | "running" |
       "scheduled" | "manual" | "success" | "failed" | "canceled" | "skipped" |
       "waiting_for_callback" | "canceling") as status ->
        Ok (status, "Pipeline " ^ status)
    | _ -> Error Invalid_response)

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
      let cfg = github_config ~host ~owner ~repo ~token in
      read_github_issue ~cfg ~execute ~number ~page:(snd (display target))
  | Github { host; owner; repo; number; object_kind = Pipeline } ->
      read_github_workflow ~cfg:(github_config ~host ~owner ~repo ~token) ~execute
        ~number ~page:(snd (display target))
  | Gitlab { host; project; number; object_kind = Issue } ->
      read_gitlab_issue ~cfg:(gitlab_config ~host ~project ~token) ~execute
        ~number ~page:(snd (display target))
  | Gitlab { host; project; number; object_kind = Pipeline } ->
      read_gitlab_pipeline ~cfg:(gitlab_config ~host ~project ~token) ~execute
        ~number ~page:(snd (display target))

let parts = function
  | Github { host; owner; repo; number; _ } -> (host, owner ^ "/" ^ repo, number)
  | Gitlab { host; project; number; _ } -> (host, project, number)
