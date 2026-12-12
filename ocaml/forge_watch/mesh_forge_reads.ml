(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type target =
  | Github of { host : string; owner : string; repo : string; number : int }
  | Gitlab of { host : string; project : string; number : int }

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

let github ~host ~owner ~repo number =
  if valid_host host && segment owner && segment repo && number > 0 then
    Some (Github { host; owner; repo; number })
  else None

let gitlab ~host ~project number =
  let parts = String.split_on_char '/' project in
  if valid_host host && List.length parts >= 2 && List.for_all segment parts && number > 0
  then Some (Gitlab { host; project; number })
  else None

type kind = Comment | Transition of string
type event = { stream : string; id : string; at : Ptime.t; kind : kind; url : string }
type snapshot = { state : string; title : string option; events : event list }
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

let pages get path parse =
  let rec loop acc page =
    if page > page_limit then Error Incomplete_read
    else
      let* json = get (Printf.sprintf "%s?per_page=%d&page=%d" path page_size page) in
      let* items = list json in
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
  | Github { host; owner; repo; number } ->
      (Printf.sprintf "%s/%s #%d" owner repo number,
       Printf.sprintf "https://%s/%s/%s/pull/%d" host owner repo number)
  | Gitlab { host; project; number } ->
      (Printf.sprintf "%s #%d" project number,
       Printf.sprintf "https://%s/%s/-/merge_requests/%d" host project number)

let title json =
  match string "title" json with
  | Some s when String.length s <= 1024 && String.trim s <> ""
                && String.is_valid_utf_8 s
                && String.for_all (fun c -> c >= ' ' && c <> '\127') s -> Some s
  | _ -> None

let finish ?(normalize = Fun.id) ~title state events =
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
  Ok { state; title; events = List.sort order (normalize unique) }

let combine_merge_events transitions =
  let rec combine acc = function
    | ({ kind = Transition "merged"; _ } as merged)
      :: { kind = Transition "closed"; at; _ } :: rest
      when Ptime.equal merged.at at -> combine (merged :: acc) rest
    | e :: rest -> combine (e :: acc) rest
    | [] -> List.rev acc
  in
  combine [] transitions

let read_github ~host ~owner ~repo ~number ~token execute =
  let api_url =
    if host = "github.com" then Ocaml_github.default_api_url
    else "https://" ^ host ^ "/api/v3"
  in
  let cfg = { Ocaml_github.api_url; owner; repo; token } in
  let http = Ocaml_github.(reader (of_request execute)) in
  let get path =
    Ocaml_github.(run_read http (Op.read cfg ~path ~decode:parse_body))
    |> Result.map_error (fun _ -> Failed_read)
  in
  let pull = Printf.sprintf "/pulls/%d" number in
  let issue = Printf.sprintf "/issues/%d" number in
  let page = snd (display (Github { host; owner; repo; number })) in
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
  let* reviews = pages get (pull ^ "/reviews") review in
  let* transitions =
    pages get (issue ^ "/events")
      (transition ~stream:"issue-event" ~page
         [ "closed"; "reopened"; "merged"; "ready_for_review"; "convert_to_draft" ])
  in
  finish ~normalize:combine_merge_events ~title:(title pr) state (discussion @ inline @ reviews @ transitions)

let read_gitlab ~host ~project ~number ~token execute =
  let base_url = "https://" ^ host in
  let cfg = { Ocaml_gitlab.base_url; project; token } in
  let http = Ocaml_gitlab.(reader (of_request execute)) in
  let get path =
    Ocaml_gitlab.(run_read http (Op.read cfg ~path ~decode:parse_body))
    |> Result.map_error (fun _ -> Failed_read)
  in
  let mr = Printf.sprintf "/merge_requests/%d" number in
  let page = snd (display (Gitlab { host; project; number })) in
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
  finish ~title:(title data) state (comments @ transitions)

let read target ~token execute =
  let scoped ~meth ~url ~headers ~body =
    if meth <> "GET" || body <> None then Error "Read required"
    else execute ~meth ~url ~headers ~body
  in
  match target with
  | Github { host; owner; repo; number } -> read_github ~host ~owner ~repo ~number ~token scoped
  | Gitlab { host; project; number } -> read_gitlab ~host ~project ~number ~token scoped

let parts = function
  | Github { host; owner; repo; number } -> (host, owner ^ "/" ^ repo, number)
  | Gitlab { host; project; number } -> (host, project, number)
