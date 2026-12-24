(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Project_native

type json = Pyjson.json

let limit = 25
let max_bytes = 2 * 1024 * 1024
let str s : json = `String s

module Page = struct
  type t = int

  let of_json = function `Int n when n >= 1 && n <= 20 -> Some n | _ -> None
end

type query = { context : context; page : Page.t }
type query_error = Fields | Identity | Boot | Revision | Page

let keys = [ "boot"; "machine_id"; "project_id"; "source_id"; "revision"; "page" ]

let query_of_json (value : json) =
  match value with
  | `Assoc fields when List.length fields = 6 && List.for_all (fun k -> List.mem_assoc k fields) keys -> (
      let field key = List.assoc key fields in
      if
        not
          (List.for_all
             (fun key -> Option.is_some (Identifier.of_json (field key)))
             [ "machine_id"; "project_id"; "source_id" ])
      then Error Identity
      else if Option.is_none (Boot.of_json (field "boot")) then Error Boot
      else if Option.is_none (Revision.of_json (field "revision")) then Error Revision
      else
        match (Page.of_json (field "page"), context_of_object value) with
        | Some page, Some context -> Ok { context; page }
        | None, _ -> Error Page
        | _, None -> Error Identity)
  | _ -> Error Fields

(* urllib.parse.urlsplit, as Python 3.12 and later does it. *)
let split_url url =
  let n = String.length url in
  let start = ref 0 in
  while !start < n && Char.code url.[!start] <= 0x20 do incr start done;
  let url = String.sub url !start (n - !start) in
  let url = String.concat "" (String.split_on_char '\t' url) in
  let url = String.concat "" (String.split_on_char '\r' url) in
  let url = String.concat "" (String.split_on_char '\n' url) in
  let scheme_char = function 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '+' | '-' | '.' -> true | _ -> false in
  let scheme, url =
    match String.index_opt url ':' with
    | Some i
      when i > 0
           && (match url.[0] with 'a' .. 'z' | 'A' .. 'Z' -> true | _ -> false)
           && String.for_all scheme_char (String.sub url 0 i) ->
        (String.lowercase_ascii (String.sub url 0 i), String.sub url (i + 1) (String.length url - i - 1))
    | _ -> ("", url)
  in
  let netloc, url =
    if String.length url >= 2 && String.sub url 0 2 = "//" then begin
      let delim =
        List.fold_left
          (fun acc c -> match String.index_from_opt url 2 c with Some i -> min acc i | None -> acc)
          (String.length url) [ '/'; '?'; '#' ]
      in
      let netloc = String.sub url 2 (delim - 2) in
      let has c = String.contains netloc c in
      if has '[' <> has ']' then raise Pyjson.Shape;
      (netloc, String.sub url delim (String.length url - delim))
    end
    else ("", url)
  in
  let cut c s =
    match String.index_opt s c with
    | Some i -> (String.sub s 0 i, String.sub s (i + 1) (String.length s - i - 1))
    | None -> (s, "")
  in
  let url, fragment = cut '#' url in
  let path, query = cut '?' url in
  (scheme, netloc, path, query, fragment)

type provider = Github | Gitlab

module Repository = struct
  type t = { provider : provider; host : string; path : string }

  let segment_char = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' -> true | _ -> false
  let unavailable = Error (Refusal.v Unsupported Issue_source_unavailable)

  let strip_slashes s =
    let n = String.length s in
    let i = ref 0 and j = ref n in
    while !i < n && s.[!i] = '/' do incr i done;
    while !j > !i && s.[!j - 1] = '/' do decr j done;
    String.sub s !i (!j - !i)

  let of_source source =
    let provider =
      match Pyjson.get_or_null source "kind" with
      | `String "github" -> Some Github
      | `String "gitlab" -> Some Gitlab
      | _ -> None
    in
    match provider with
    | None -> Error (Refusal.v Unsupported Issue_provider_unavailable)
    | Some provider -> (
        let url =
          match Pyjson.get source "url" with
          | Some (`String s) -> s
          | Some (`List _ | `Assoc _) -> raise Pyjson.Shape (* unhashable: lru_cache raises TypeError *)
          | Some other when Pyjson.truthy other -> raise Pyjson.Shape
          | Some _ | None -> "" (* urlsplit of a false value is an empty URL *)
        in
        let scheme, netloc, path, query, fragment = split_url url in
        let expected = match provider with Github -> "github.com" | Gitlab -> "gitlab.com" in
        if scheme <> "https" || netloc <> expected || query <> "" || fragment <> "" then unavailable
        else
          let parts = String.split_on_char '/' (strip_slashes path) in
          let parts =
            match (provider, List.rev parts) with
            | Github, "issues" :: rest when List.length parts = 3 -> List.rev rest
            | Gitlab, "issues" :: "-" :: rest -> List.rev rest
            | _ -> parts
          in
          let ok_segment p = Pyjson.is_ascii_set segment_char ~min:1 ~max:100 p && p <> "." && p <> ".." in
          if List.length parts < 2 || (provider = Github && List.length parts <> 2) || not (List.for_all ok_segment parts)
          then unavailable
          else Ok { provider; host = expected; path = String.concat "/" parts })

  let equal a b = a.provider = b.provider && a.host = b.host && String.equal a.path b.path
end

type column = Todo | Done | Cancelled | Unknown_column

type issue = {
  number : int;
  identity : json;
  title : string;
  state : string;
  column : column;
  labels : json list;
  assignees : string list;
  description : string option;
  description_truncated : bool;
  updated_at : string;
  url : string;
}

let text (value : json) bound =
  match value with
  | `String s ->
      let b = Buffer.create (String.length s) in
      String.iter
        (fun c -> if Char.code c >= 32 || c = '\n' || c = '\r' || c = '\t' then Buffer.add_char b c)
        s;
      Pyjson.take_code_points bound (Buffer.contents b)
  | _ -> raise Pyjson.Shape

(* [type(value) is int and 0 < value < 2**64] *)
let stable_id : json -> string option = function
  | `Int n when n > 0 -> Some (string_of_int n)
  | `Intlit s
    when String.length s > 0 && s.[0] <> '-'
         && (String.length s < 20 || (String.length s = 20 && s < "18446744073709551616")) ->
      Some s
  | _ -> None

let native_identity provider row : json =
  match stable_id (Pyjson.get_or_null row "id") with
  | None -> `Null
  | Some issue_id ->
      let node_char = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '+' | '/' | '=' | ':' | '-' -> true | _ -> false in
      let node_id =
        match (provider, Pyjson.get_or_null row "node_id") with
        | Github, `String s when Pyjson.is_ascii_set node_char ~min:1 ~max:240 s -> str s
        | _ -> `Null
      in
      let host, project_id =
        match provider with
        | Github -> ("github.com", `Null)
        | Gitlab -> (
            ("gitlab.com", match stable_id (Pyjson.get_or_null row "project_id") with Some s -> str s | None -> `Null))
      in
      `Assoc [ ("host", str host); ("issue_id", str issue_id); ("node_id", node_id); ("project_id", project_id) ]

let hex_colour s =
  let hex = function '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true | _ -> false in
  let digits =
    if String.length s = 7 && s.[0] = '#' then Some (String.sub s 1 6)
    else if String.length s = 6 then Some s
    else None
  in
  match digits with Some d when String.for_all hex d -> Some ("#" ^ d) | _ -> None

let rec take n = function x :: rest when n > 0 -> x :: take (n - 1) rest | _ -> []

let column_of_state state reason =
  if state = "open" || state = "opened" then Todo
  else if state = "closed" && reason = Some "not_planned" then Cancelled
  else if state = "closed" then Done
  else Unknown_column

let issue_of_row provider (repo : Repository.t) row =
  try
    let number =
      match Pyjson.get_or_null row (match provider with Github -> "number" | Gitlab -> "iid") with
      | `Int n when n >= 1 && n < 1 lsl 53 -> n
      | _ -> raise Pyjson.Shape
    in
    let state = text (Pyjson.get_or_null row "state") 80 in
    let list_of key = match Pyjson.get row key with Some (`List l) -> take 32 l | _ -> [] in
    let labels =
      List.filter_map
        (fun label ->
          try
            let name, colour =
              match label with
              | `Assoc _ ->
                  let colour = match Pyjson.get label "color" with Some (`String c) -> hex_colour c | _ -> None in
                  (text (Pyjson.get_or_null label "name") 240, colour)
              | other -> (text other 240, None)
            in
            Some (`Assoc (("name", str name) :: (match colour with Some c -> [ ("color", str c) ] | None -> [])))
          with Pyjson.Shape -> None)
        (list_of "labels")
    in
    let assignees =
      match Pyjson.get row "assignees" with
      | Some (`List people) ->
          List.filter_map
            (fun person ->
              try Some (text (Pyjson.get_or_null person (match provider with Github -> "login" | Gitlab -> "username")) 240)
              with Pyjson.Shape -> None)
            (take 20 people)
      | _ -> []
    in
    let reason = match provider with Github -> Pyjson.string_member row "state_reason" | Gitlab -> None in
    let column = column_of_state state reason in
    let description = Pyjson.get_or_null row (match provider with Github -> "body" | Gitlab -> "description") in
    let title = text (Pyjson.get_or_null row "title") 240 in
    let updated_at = text (Option.value (Pyjson.get row "updated_at") ~default:(str "")) 80 in
    Some
      {
        number;
        identity = native_identity provider row;
        title;
        state;
        column;
        labels = (labels : json list);
        assignees;
        description = (match description with `String _ -> Some (text description 32768) | _ -> None);
        description_truncated = (match description with `String s -> Pyjson.code_points s > 32768 | _ -> false);
        updated_at;
        url =
          Printf.sprintf "https://%s.com/%s/%s%d"
            (match provider with Github -> "github" | Gitlab -> "gitlab")
            repo.path
            (match provider with Github -> "issues/" | Gitlab -> "-/issues/")
            number;
      }
  with Pyjson.Shape -> None

let github_issue_of_row (repo : Repository.t) (row : Ocaml_github.Issue.row) =
  let bounded n = Option.map (fun s -> text (str s) n) in
  match row.number, bounded 80 row.state, bounded 240 row.title with
  | Some number, Some state, Some title when number >= 1 && number < 1 lsl 53 ->
      let updated_at = Option.value (bounded 80 row.updated_at) ~default:"" in
      let identity =
        match row.id with
        | None -> `Null
        | Some id ->
            let node_char = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '+' | '/' | '=' | ':' | '-' -> true | _ -> false in
            let node_id = match row.node_id with
              | Some s when Pyjson.is_ascii_set node_char ~min:1 ~max:240 s -> str s
              | _ -> `Null in
            `Assoc [ ("host", str repo.host); ("issue_id", str id);
              ("node_id", node_id); ("project_id", `Null) ]
      in
      let labels = List.filter_map (fun label ->
        Option.bind label (fun (label : Ocaml_github.Label.t) ->
          Option.map (fun name ->
            let colour = Option.bind label.color hex_colour in
            `Assoc (("name", str name) :: (match colour with Some c -> [ "color", str c ] | None -> [])))
            (bounded 240 label.name))) (take 32 row.labels) in
      let assignees = List.filter_map (bounded 240) (take 20 row.assignees) in
      let column = column_of_state state row.state_reason in
      Some { number; identity; title; state; column; labels; assignees;
        description = bounded 32768 row.body;
        description_truncated = Option.fold ~none:false ~some:(fun s -> Pyjson.code_points s > 32768) row.body;
        updated_at;
        url = Printf.sprintf "https://%s/%s/issues/%d" repo.host repo.path number;
      }
  | _ -> None

let gitlab_issue_of_row (repo : Repository.t) (row : Ocaml_gitlab.issue_page_row) =
  let bounded n = Option.map (fun s -> text (str s) n) in
  match row.ip_iid, bounded 80 row.ip_state, bounded 240 row.ip_title with
  | Some number, Some state, Some title when number >= 1 && number < 1 lsl 53 ->
      let updated_at = Option.value (bounded 80 row.ip_updated_at) ~default:"" in
      let identity =
        match row.ip_id with
        | None -> `Null
        | Some id -> `Assoc [ ("host", str repo.host); ("issue_id", str id);
            ("node_id", `Null); ("project_id", Option.fold ~none:`Null ~some:str row.ip_project_id) ]
      in
      let labels = List.filter_map (fun label ->
        let open Ocaml_gitlab in
        Option.bind label (fun label ->
          Option.map (fun name ->
            let colour = Option.bind label.il_color hex_colour in
            `Assoc (("name", str name) :: (match colour with Some c -> [ "color", str c ] | None -> [])))
            (bounded 240 label.il_name))) (take 32 row.ip_labels) in
      let assignees = List.filter_map (bounded 240) (take 20 row.ip_assignees) in
      let column = column_of_state state None in
      Some { number; identity; title; state; column; labels; assignees;
        description = bounded 32768 row.ip_description;
        description_truncated = Option.fold ~none:false ~some:(fun s -> Pyjson.code_points s > 32768) row.ip_description;
        updated_at;
        url = Printf.sprintf "https://%s/%s/-/issues/%d" repo.host repo.path number;
      }
  | _ -> None

let issue_to_json i : json =
  `Assoc
    [
      ("id", str (string_of_int i.number));
      ("native_identity", i.identity);
      ("title", str i.title);
      ("state", str i.state);
      ( "column",
        str (match i.column with Todo -> "todo" | Done -> "done" | Cancelled -> "cancelled" | Unknown_column -> "unknown") );
      ("labels", `List i.labels);
      ("assignees", `List (List.map str i.assignees));
      ("priority", `Null);
      ("description", match i.description with Some d -> str d | None -> `Null);
      ("description_truncated", `Bool i.description_truncated);
      ("updated_at", str i.updated_at);
      ("url", str i.url);
    ]

let iso_utc seconds =
  let micros = Float.to_int (Float.round (seconds *. 1e6)) in
  let whole = if micros >= 0 then micros / 1_000_000 else (micros - 999_999) / 1_000_000 in
  let micro = micros - (whole * 1_000_000) in
  match Ptime.of_float_s (float_of_int whole) with
  | None -> invalid_arg "iso_utc"
  | Some t ->
      let (y, m, d), ((hh, mm, ss), _) = Ptime.to_date_time ~tz_offset_s:0 t in
      Printf.sprintf "%04d-%02d-%02dT%02d:%02d:%02d%s+00:00" y m d hh mm ss
        (if micro = 0 then "" else Printf.sprintf ".%06d" micro)

type t = {
  host : host;
  cli : Cli_runner.t;
  getenv : string -> string option;
  sleep : float -> unit;
  with_timeout : 'a. float -> (unit -> 'a) -> ('a, unit) result;
  now : unit -> float;
  deadline : float;
  mutable active : int;
}

let create ~host ~cli ~getenv ~clock ~now ?(deadline = 20.) () =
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
    now;
    deadline;
    active = 0;
  }

type outcome = Issues of json | Refused of Refusal.t | Http_error of host_error

let refuse status code = raise (Refuse (Refusal.v status code))

let source t (c : context) =
  let settings = settings t.host c (`Assoc [ ("kind", str "source"); ("source_id", str (c.source_id :> string)) ]) in
  let source = Pyjson.get_obj_default settings "source" in
  if
    (not (Pyjson.equal (Pyjson.get_or_null settings "kind") (str "source")))
    || not (Pyjson.equal (Pyjson.get_or_null source "id") (str (c.source_id :> string)))
  then refuse Refused Unknown_source;
  match Repository.of_source source with Ok r -> r | Error r -> raise (Refuse r)

let collect t (q : query) =
  let c = q.context in
  let before = source t c in
  let page = (q.page :> int) in
  (* The provider CLI retains authentication and process isolation. The forge
     library supplies the GET endpoint and decodes the JSON response. *)
  let execute ~program ~prefix ~url ~headers:_ =
    if not (String.starts_with ~prefix url) then
      refuse Unavailable Issue_read_unavailable;
    let endpoint = String.sub url (String.length prefix) (String.length url - String.length prefix) in
    let executable = Cli_runner.which ~path:(t.getenv "PATH") program in
    match t.cli.run ~allow_list:true ~executable [ "api"; "--hostname"; before.host; "--method"; "GET"; endpoint ] with
    | Ok value -> Ok value
    | Error { Refusal.status = Unsupported; _ } -> refuse Unsupported Issue_cli_unavailable
    | Error _ -> refuse Unavailable Issue_read_unavailable
  in
  let checked_page = function
    | Ok rows when List.length rows <= limit -> rows
    | _ -> raise Pyjson.Shape
  in
  let partial = ref false in
  let project = function
    | Some issue -> Some (issue_to_json issue)
    | None -> partial := true; None
  in
  let items, row_count =
    match before.provider with
    | Github ->
        let owner, repo = match String.split_on_char '/' before.path with
          | [owner; repo] -> owner, repo | _ -> raise Pyjson.Shape in
        let cfg = { Ocaml_github.Config.api_url = Ocaml_github.Config.default_api_url; owner; repo; token = "" } in
        let get = execute ~program:"gh" ~prefix:(cfg.api_url ^ "/") in
        let rows = checked_page Ocaml_github.(run_read_json ~get
          (Issue.list_page_with_shapes cfg ~state:`All ~per_page:limit ~page ())) in
        let items = List.filter_map (function
          | _, Some { Ocaml_github.Issue.pull_request_present = true; _ } -> None
          | row, Some { Ocaml_github.Issue.pull_request_present = false; updated_at_valid = true } -> project (Option.bind row (github_issue_of_row before))
          | _ -> project None) rows in
        items, List.length rows
    | Gitlab ->
        let cfg = { Ocaml_gitlab.base_url = "https://" ^ before.host; project = before.path; token = "" } in
        let get = execute ~program:"glab" ~prefix:(cfg.base_url ^ "/api/v4/") in
        let rows = checked_page Ocaml_gitlab.(run_read_json ~get (Issue.list_page cfg ~per_page:limit ~page)) in
        let items = List.filter_map (fun row -> project (Option.bind row (gitlab_issue_of_row before))) rows in
        items, List.length rows
  in
  if not (Repository.equal (source t c) before) then refuse Stale Source_changed;
  `Assoc
    [
      ("provider", str (match before.provider with Github -> "github" | Gitlab -> "gitlab"));
      ("repository", str before.path);
      ("items", `List items);
      ("partial", `Bool !partial);
      ("has_more", `Bool (row_count = limit && page < 20));
      ("page", `Int page);
      ("observed_at", str (iso_utc (t.now ())));
    ]

type watched = Finished of (json, exn) result | Closed

let request t (q : query) ~disconnected =
  if t.active >= 2 then Refused (Refusal.v Unavailable Issue_reader_busy)
  else begin
    t.active <- t.active + 1;
    Fun.protect ~finally:(fun () -> t.active <- t.active - 1) @@ fun () ->
    let closed () = match disconnected with Some f -> f () | None -> false in
    let watcher () =
      match disconnected with
      | None -> Eio.Fiber.await_cancel ()
      | Some closed ->
          while not (closed ()) do t.sleep 0.1 done;
          Closed
    in
    let collected () =
      match collect t q with
      | issues -> Finished (Ok issues)
      | exception (Eio.Cancel.Cancelled _ as c) -> raise c
      | exception e -> Finished (Error e)
    in
    match t.with_timeout t.deadline (fun () -> Eio.Fiber.first collected watcher) with
    | Error () -> Refused (Refusal.v Unavailable Issue_reader_deadline)
    | Ok Closed -> Refused (Refusal.v Cancelled Issue_reader_disconnected)
    | Ok (Finished _) when closed () -> Refused (Refusal.v Cancelled Issue_reader_disconnected)
    | Ok (Finished (Ok issues)) -> Issues issues
    | Ok (Finished (Error e)) -> (
        match e with
        | Refuse r -> Refused r
        | Http_failure e -> Http_error e
        | Pyjson.Shape | Eio.Io _ | Unix.Unix_error _ | Stack_overflow | Invalid_argument _ | Failure _ ->
            Refused (Refusal.v Unavailable Issue_reader_invalid)
        | e -> raise e)
  end

let reply (q : query) outcome : json =
  `Assoc
    ([ ("kind", str "mesh-project-issues-reply"); ("version", `Int 1) ]
    @ context_fields q.context
    @ [ ("page", `Int (q.page :> int)) ]
    @
    match outcome with
    | Issues i -> [ ("status", str "ok"); ("issues", i) ]
    | Refused r -> [ ("status", str (Refusal.status_string r.status)); ("code", str (Refusal.code_string r.code)) ]
    | Http_error _ -> [])

type http_reply = { status : int; content_type : string; cache_control : string option; body : string }

let text_reply status body = { status; content_type = "text/plain; charset=utf-8"; cache_control = None; body }

let handle t ~body ~disconnected =
  if String.length body > 8192 then
    text_reply 413 "Maximum request body size 8192 exceeded."
  else
    match Pyjson.decode_unique ~max_bytes:8192 body with
    | Error _ -> text_reply 400 "Invalid project issue request"
    | Ok value -> (
        match query_of_json value with
        | Error _ -> text_reply 400 "Invalid project issue request"
        | Ok q -> (
            match request t q ~disconnected with
            | Http_error e -> text_reply e.http_status e.text
            | outcome ->
                let wire = Pyjson.wire (reply q outcome) in
                let wire =
                  if String.length wire > max_bytes then Pyjson.dumps_default (reply q (Refused (Refusal.v Unavailable Issue_result_capacity)))
                  else wire
                in
                { status = 200; content_type = "application/json"; cache_control = Some "no-store"; body = wire }))
