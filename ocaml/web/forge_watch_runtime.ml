(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Store = Mesh_watch_store
module Watch = Mesh_watch_dispatch
module Identity = Mesh_mail_ids.Identity

type http =
  meth:string ->
  url:string ->
  headers:(string * string) list ->
  body:string option ->
  (string, string) result

let poll_batch_size = 16

(* Count a turn only when a poll reaches the transport past the quota gate. *)
let poll_send : (unit -> unit) Eio.Fiber.key = Eio.Fiber.create_key ()
let poll_deadline : float Eio.Fiber.key = Eio.Fiber.create_key ()

let note_poll_send () =
  Option.iter (fun notify -> notify ()) (Eio.Fiber.get poll_send)

let poll_batches ~compare items =
  let rec take n acc = function
    | rest when n = 0 -> (List.rev acc, rest)
    | [] -> (List.rev acc, [])
    | item :: rest -> take (n - 1) (item :: acc) rest
  in
  let rec chunks acc = function
    | [] -> List.rev acc
    | rest ->
        let batch, remaining = take poll_batch_size [] rest in
        chunks (batch :: acc) remaining
  in
  chunks [] (List.stable_sort compare items)

let iter_poll_batch ~serialized_host poll batch =
  let groups = Hashtbl.create poll_batch_size in
  let jobs =
    List.filter_map
      (fun item ->
        match serialized_host item with
        | None -> Some (fun () -> poll item)
        | Some host ->
            match Hashtbl.find_opt groups host with
            | Some pending ->
                Queue.add item pending;
                None
            | None ->
                let pending = Queue.create () in
                Queue.add item pending;
                Hashtbl.add groups host pending;
                Some (fun () -> Queue.iter poll pending))
      batch
  in
  Eio.Fiber.List.iter (fun job -> job ()) jobs

let private_read ~max_size path =
  if Filename.is_relative path then Error ()
  else
    try
      let info = Unix.lstat path in
      if
        info.st_kind <> Unix.S_REG
        || info.st_uid <> Unix.geteuid ()
        || info.st_perm land 0o077 <> 0
        || info.st_size > max_size
      then Error ()
      else
        let fd =
          Unix.openfile path
            [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ]
            0
        in
        let channel = Unix.in_channel_of_descr fd in
        Fun.protect
          ~finally:(fun () -> close_in_noerr channel)
          (fun () ->
            let actual = Unix.fstat fd in
            if
              actual.st_ino <> info.st_ino
              || actual.st_dev <> info.st_dev
              || actual.st_uid <> Unix.geteuid ()
              || actual.st_perm land 0o077 <> 0
            then Error ()
            else
              let data = really_input_string channel info.st_size in
              match input_char channel with
              | _ -> Error ()
              | exception End_of_file -> Ok data)
    with Unix.Unix_error _ | Sys_error _ | End_of_file -> Error ()


(* The credential of a canonical host: tokens/<host>, a private regular file
   read again at each forge read (private_read: owner, no group or other
   bits, at most 4096 bytes, checked again on the open descriptor), holding
   one printable token. *)
let token_text data =
  let token = String.trim data in
  if token = "" || not (String.for_all (fun c -> c >= '!' && c <= '~') token)
  then Error ()
  else Ok token

let canonical_host host = Forge_watch_provider.dns_host host = Some host

let managed_credential ~account host =
  account <> None || List.mem host [ "github.com"; "gitlab.com" ]

(* Whether the host has a credential file, without reading it. *)
let credential ~tokens_dir ~account host =
  canonical_host host
  && (let path = Forge_watch_provider.token_path ~tokens_dir ~account host in
      if managed_credential ~account host then
        not (Filename.is_relative tokens_dir)
        && Forge_watch_credentials.safe_dir tokens_dir
        && (account = None || Forge_watch_credentials.safe_dir
              (Forge_watch_provider.token_dir ~tokens_dir account))
        && Option.is_some (Forge_watch_credentials.private_stat path)
      else match Unix.lstat path with
      | info -> info.st_kind = Unix.S_REG
      | exception Unix.Unix_error _ -> false)

let token ~tokens_dir ~account host =
  if not (canonical_host host && (not (managed_credential ~account host) || credential ~tokens_dir ~account host))
  then Error ()
  else
    Result.bind
      (private_read ~max_size:4096 (Forge_watch_provider.token_path ~tokens_dir ~account host))
      token_text

let tokens_dir conf_dir =
  Filename.concat (Filename.concat conf_dir "forge-watch") "tokens"

let store_path conf_dir =
  Filename.concat (Filename.concat conf_dir "forge-watch") "watch.sqlite3"

(* Restore also runs when the connector is disabled. Preserve an existing
   store without creating a watch database on installations that never used it. *)
let with_existing_store ~conf_dir ~missing f =
  let path = store_path conf_dir in
  match Unix.lstat path with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Ok missing
  | exception Unix.Unix_error _ -> Error Store.Storage
  | _ ->
      Result.bind (Store.open_store path) (fun store ->
          Fun.protect ~finally:(fun () -> Store.close store) (fun () -> f store))

let transfer_existing ~conf_dir ~old_ ~new_ =
  with_existing_store ~conf_dir ~missing:() (fun store ->
      Store.transfer_incarnation store ~old_ ~new_)

let has_existing ~conf_dir recipient =
  with_existing_store ~conf_dir ~missing:false (fun store -> Store.has_recipient store recipient)

(* Forge watch is on when tokens/ is a directory of this user that no other
   user can write. *)
let enablement path =
  match Unix.lstat path with
  | info when info.st_kind <> Unix.S_DIR ->
      Error ("credentials-directory", "its credential path is not a directory")
  | info when info.st_uid = Unix.geteuid () && info.st_perm land 0o022 = 0 -> Ok ()
  | _ -> Error ("credentials-directory", "its credential directory is not private to this user")
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      Error ("credentials-missing", "no credential directory")
  | exception Unix.Unix_error _ ->
      Error ("credentials-directory", "its credential directory is unreadable")

(* An empty private store lets the owner provision their first credential in
   Configuration. Never repair an existing unsafe path or traverse a symlink. *)
let initialize_tokens path =
  let create directory =
    match Unix.mkdir directory 0o700 with
    | () -> Ok ()
    | exception Unix.Unix_error (Unix.EEXIST, _, _) -> Ok ()
    | exception Unix.Unix_error _ ->
        Error ("credentials-directory", "unable to create its credential directory") in
  let ( let* ) = Result.bind in
  let parent = Filename.dirname path in
  let* () = create parent in
  let* () = enablement parent in
  let* () = create path in
  enablement path

type auto_approve = Off | Every_host | Hosts of string list

(* MESH_FORGE_WATCH_AUTO_APPROVE: unset or empty is off, [*] alone every host,
   else hosts separated by commas (trimmed, lowercased, empty items dropped).
   Any invalid item turns the whole setting off, with a line to log. *)
let auto_approve_setting = function
  | None -> (Off, None)
  | Some raw -> (
      let items =
        String.split_on_char ',' raw
        |> List.map (fun item -> String.lowercase_ascii (String.trim item))
        |> List.filter (fun item -> item <> "")
      in
      match items with
      | [] -> (Off, None)
      | [ "*" ] -> (Every_host, None)
      | items when List.for_all canonical_host items -> (Hosts items, None)
      | _ ->
          ( Off,
            Some
              "mesh-web: MESH_FORGE_WATCH_AUTO_APPROVE has an invalid host; \
               auto-approve is off" ))

let covers setting host =
  match setting with
  | Off -> false
  | Every_host -> true
  | Hosts hosts -> List.mem host hosts

module Host = Mesh_connector_host

let digest value = Digestif.SHA256.(to_hex (digest_string value))
let connector_id = "org.session-mesh.forge-watch"
let action = connector_id ^ ".read"
let connector_digest = digest (connector_id ^ "/1")

type api_routes = {
  host : string;
  detail : string;
  singles : string list;
  paged : string list;
  workflows : string option;
}

let api_routes uri =
  let github_repo host owner repo =
    let host, prefix = if host = "github.com" then ("api.github.com", "") else (host, "/api/v3") in
    (host, prefix ^ "/repos/" ^ owner ^ "/" ^ repo)
  in
  let issue host detail paged = Some { host; detail; singles = [ detail ]; paged; workflows = None } in
  match (Uri.host uri, String.split_on_char '/' (Uri.path uri)) with
  | Some host, [ ""; owner; repo; "pull"; number ] when host <> "gitlab.com" ->
      let host, repo = github_repo host owner repo in
      let pull = repo ^ "/pulls/" ^ number
      and issue = repo ^ "/issues/" ^ number in
      Some
        { host; detail = pull; singles = [ pull ]; workflows = Some (repo ^ "/actions/runs");
          paged = [ issue ^ "/comments"; pull ^ "/comments"; pull ^ "/reviews"; issue ^ "/events" ] }
  | Some host, [ ""; owner; repo; "issues"; number ] when host <> "gitlab.com" ->
      let host, repo = github_repo host owner repo in
      let detail = repo ^ "/issues/" ^ number in
      issue host detail [ detail ^ "/comments"; detail ^ "/events" ]
  | Some host, [ ""; owner; repo; "actions"; "runs"; number ] when host <> "gitlab.com" ->
      let host, repo = github_repo host owner repo in
      issue host (repo ^ "/actions/runs/" ^ number) []
  | Some host, "" :: rest when host <> "github.com" -> (
      match List.rev rest with
      | number :: ("merge_requests" | "issues" | "pipelines" as resource) :: "-" :: project ->
          let project = String.concat "%2F" (List.rev project) in
          let detail = "/api/v4/projects/" ^ project ^ "/" ^ resource ^ "/" ^ number in
          (match resource with
          | "merge_requests" -> Some
            { host; detail; singles = [ detail; detail ^ "/approvals" ]; workflows = None;
              paged = [ detail ^ "/discussions"; detail ^ "/resource_state_events"; detail ^ "/pipelines" ] }
          | "issues" -> issue host detail [ detail ^ "/notes"; detail ^ "/resource_state_events" ]
          | _ -> issue host detail [])
      | _ -> None)
  | _ -> None

let scoped_execute ~request execute =
  let routes = api_routes (Uri.of_string request) in
  let head = ref None in
  fun ~meth ~url ~headers ~body ->
    let uri = Uri.of_string url in
    let page_query = function
      | [ ("page", [ number ]); ("per_page", [ "100" ]) ] ->
          Option.fold ~none:false
            ~some:(fun n -> n >= 1 && n <= 100 && string_of_int n = number)
            (int_of_string_opt number)
      | _ -> false
    in
    let allowed routes =
      let path = Uri.path uri in
      let query = List.sort compare (Uri.query uri) in
      let allowed_workflows =
        match routes.workflows, !head, query with
        | Some endpoint, Some head, ("head_sha", [ sha ]) :: page ->
            path = endpoint && sha = head && page_query page
        | _ -> false
      in
      Uri.host uri = Some routes.host
      && ((List.mem path routes.singles && Uri.verbatim_query uri = None)
        || (List.mem path routes.paged && page_query query)
        || allowed_workflows)
    in
    if
      Option.fold ~none:false ~some:allowed routes && meth = "GET" && body = None
      && Uri.scheme uri = Some "https"
      && Uri.userinfo uri = None
      && Uri.port uri = None
      && Uri.fragment uri = None
    then
      let allowed_header (name, value) =
        List.mem
          (String.lowercase_ascii name)
          [
            "accept";
            "authorization";
            "content-type";
            "private-token";
            "x-github-api-version";
          ]
        && String.for_all (fun c -> c >= ' ' && c <= '~') value
      in
      if List.for_all allowed_header headers then (
        let github_detail =
          Option.fold ~none:false
            ~some:(fun routes -> Option.is_some routes.workflows && Uri.path uri = routes.detail)
            routes
        in
        if github_detail then head := None;
        let result = execute ~meth ~url ~headers ~body in
        if github_detail then
          Result.iter
            (fun data ->
              try head := Mesh_forge_reads.github_head (Yojson.Safe.from_string data)
              with Yojson.Json_error _ -> ())
            result;
        result)
      else Error "Invalid forge request header"
    else Error "Forge request outside the configured scope"

let scope (grant : Store.grant) =
  let recipient = grant.incarnation in
  let project = digest grant.request in
  let resource =
    digest (grant.grant_id ^ ":" ^ Int64.to_string grant.activation)
  in
  {
    Host.Policy.subject = digest (Yojson.Safe.to_string (Identity.to_json recipient));
    project;
    resource;
  }

let encode ~fingerprint (state, title, (events : Store.occurrence list), signals) =
  `List [ `Bool (state = "closed" || state = "merged"); `String fingerprint;
    (match title with None -> `Null | Some value -> `String value); `List
    (List.map
       (fun (e : Store.occurrence) -> `List [ `String e.key; `String e.text ])
       events); Mesh_forge_signals.to_json signals ]

let decode ~now ~grant = function
  | `List [ `Bool closed; `String fingerprint; title; `List events; signals ] ->
      let rec loop acc = function
        | [] -> Ok (List.rev acc)
        | `List [ `String key; `String text ] :: rest ->
            loop ({ Store.key; text } :: acc) rest
        | _ -> Error ()
      in
      let observation display_title =
        let activity = Some { Store.closed; fingerprint; now = now () } in
        match Mesh_forge_signals.of_json signals with
        | Some signals ->
            Result.map (fun events -> { Watch.events; display_title; activity; signals }) (loop [] events)
        | None -> Error ()
      in
      (match title with
       | `Null -> observation None
       | `String title -> observation (Some { Store.grant; title })
       | _ -> Error ())
  | _ -> Error ()

let connector () =
  let host = Host.create () in
  let ( let* ) = Result.bind in
  let manifest =
    `Assoc
      [
        ("id", `String connector_id);
        ("version", `String "1");
        ("manifestVersion", `Int 1);
        ( "actions",
          `List
            [ `Assoc [ ("id", `String action); ("effect", `String "read") ] ] );
      ]
  in
  let* manifest =
    Host.Policy.manifest ~digest:connector_digest manifest
    |> Result.map_error (fun _ -> ())
  in
  let* () = Host.register host manifest |> Result.map_error (fun _ -> ()) in
  let* () =
    Host.activate host
      {
        Host.Policy.id = connector_id;
        version = "1";
        digest = connector_digest;
        actions = [ action ];
      }
    |> Result.map_error (fun _ -> ())
  in
  Ok host

(* The connector's grant for one granted pair. Its executor checks the store
   at each step: a grant revoked meanwhile reads no credential, sends no
   request and releases no result. *)
let connect connector ~clock ~tokens_dir ~(identity : G4_routes.backends) ~granted ~execute ~with_read
    (grant : Store.grant) =
  match Forge_watch_provider.selection grant.request with
  | None -> false
  | Some (request, account) ->
      let recipient = grant.incarnation and binding = grant.request in
      let current () =
        match granted ~recipient ~binding with
        | Some (latest : Store.grant) ->
            latest.grant_id = grant.grant_id && latest.activation = grant.activation
        | None -> false
      in
      let ( let* ) = Result.bind in
      let read () =
        let* token =
          if current () then identity.blocking (fun () -> token ~tokens_dir ~account request.host)
          else Error ()
        in
        (* Hash fixed-width digests in request order. Edits can change a
           response without adding a notice or changing the request title. *)
        let pages = Buffer.create 512 in
        let scoped = scoped_execute ~request:request.binding execute in
        let checked ~meth ~url ~headers ~body =
          if not (current ()) then Error "Forge watch revoked"
          else scoped ~meth ~url ~headers ~body
        in
        let execute ~meth ~url ~headers ~body =
          let* data = checked ~meth ~url ~headers ~body in
          Buffer.add_string pages (digest url);
          Buffer.add_string pages (digest data);
          Ok data
        in
        (* Optional streams share a time budget and leave time to record the
           legacy observation. Their failures do not perturb its fingerprint. *)
        let optional_deadline = lazy (
          let limit = Eio.Time.now clock +. 8. in
          match Eio.Fiber.get poll_deadline with
          | Some deadline -> min limit (deadline -. 2.)
          | None -> limit)
        in
        let approvals_deadline = lazy (
          let start = Eio.Time.now clock in
          start +. ((Lazy.force optional_deadline -. start) /. 2.))
        in
        let optional_execute ~meth ~url ~headers ~body =
          let deadline =
            if String.ends_with ~suffix:"/approvals" (Uri.path (Uri.of_string url))
            then Lazy.force approvals_deadline else Lazy.force optional_deadline
          in
          let remaining = deadline -. Eio.Time.now clock in
          if remaining <= 0. then Error "Optional forge read timed out"
          else
            match Eio.Time.with_timeout clock remaining (fun () ->
                Ok (checked ~meth ~url ~headers ~body)) with
            | Ok read -> read
            | Error `Timeout -> Error "Optional forge read timed out"
        in
        let* result = Forge_watch_provider.poll ~optional_execute request.target ~token execute in
        if current () then Ok (encode ~fingerprint:(digest (Buffer.contents pages)) result) else Error ()
      in
      let execute_read _ =
        match api_routes (Uri.of_string request.binding) with
        | None -> Error ()
        | Some routes -> with_read routes.host read
      in
      (* Grant_exists: the pair is already connected *)
      current ()
      && (ignore (Host.grant_read connector ~digest:connector_digest ~action
                   (scope grant) execute_read);
          true)

let disconnect connector (grant : Store.grant) =
  ignore
    (Host.revoke connector ~digest:connector_digest ~action
       (scope grant))

let hooks ~now ~store ~granted ~live ~connect ~(identity : G4_routes.backends) ~connector =
  let authorize ~recipient ~binding =
    Option.is_some (granted ~recipient ~binding) && live recipient
  in
  let read ~recipient ~binding =
    match granted ~recipient ~binding with
    | None -> Error ()
    | Some (grant : Store.grant) -> (
        connect grant;
        match
          Host.read connector ~digest:connector_digest ~action
            (scope grant) `Null
        with
        | Error _ -> Error ()
        | Ok events -> decode ~now ~grant:grant.grant_id events)
  in
  let deliver (sub : Store.subscription) delivery =
    if not (authorize ~recipient:sub.recipient ~binding:sub.binding) then
      Watch.Not_delivered
    else
      match
        identity.blocking (fun () ->
            Store.accept_notice store sub.watch delivery)
      with
      | Ok true -> Watch.Accepted
      | Ok false | Error Store.Revoked -> Watch.Not_delivered
      | Error (Store.Invalid | Store.Storage | Store.Limit) -> Watch.Unknown
  in
  (* This backend commits the notice and receipt in one transaction. Repeating
     that transaction is safe even if a previous result was lost. *)
  {
    Watch.blocking = identity.blocking;
    authorize;
    read;
    deliver;
    receipt = deliver;
  }

let https ~net ~clock =
  let ( let* ) = Result.bind in
  let config =
    let* authenticator = Ca_certs.authenticator () in
    Tls.Config.client ~authenticator ()
  in
  match config with
  | Error _ -> Error "No TLS trust store for forge watches"
  | Ok config ->
      Mirage_crypto_rng_unix.use_default ();
      let client =
        Cohttp_eio.Client.make
          ~https:
            (Some
               (fun uri flow ->
                 let name = Uri.host uri |> Option.get in
                 let host =
                   match
                     Result.bind (Domain_name.of_string name) Domain_name.host
                   with
                   | Ok host -> host
                   | Error _ -> invalid_arg "Invalid forge host"
                 in
                 Tls_eio.client_of_flow config ~host flow))
          net
      in
      let send ~max_size ~meth ~url ~headers ~body =
        let uri = Uri.of_string url in
        if
          Uri.scheme uri <> Some "https"
          || Uri.host uri = None
          || Uri.userinfo uri <> None
          || Uri.port uri <> None
        then Error "Invalid forge request"
        else
          try
            Eio.Time.with_timeout_exn clock 10. (fun () ->
                Eio.Switch.run ~name:"forge-watch-http" (fun sw ->
                    let headers =
                      Http.Header.of_list
                        (("User-Agent", "forge-watch") :: headers)
                    in
                    let response, body =
                      let body = Option.map Cohttp_eio.Body.of_string body in
                      Cohttp_eio.Client.call client ~sw ~headers ?body meth uri
                    in
                    let status = Http.Status.to_int (Http.Response.status response) in
                    let header =
                      Forge_watch_http.response_header (Http.Response.headers response)
                    in
                    let* data =
                      if status <> 200 then Ok ""
                      else
                        Eio.Buf_read.parse Eio.Buf_read.take_all
                          ~max_size body
                        |> Result.map_error (fun _ -> "Forge response too large")
                    in
                    Ok (status, header, data)))
          with
          | Eio.Cancel.Cancelled _ as error -> raise error
          | _ -> Error "Forge request failed"
      in
      let get ~meth ~url ~headers ~body =
        if meth <> "GET" || body <> None then Error "Invalid forge request"
        else send ~max_size:(2 * 1024 * 1024) ~meth:`GET ~url ~headers ~body
      in
      let renew operation ~token =
        let meth, url, body, headers = Forge_watch_credentials.request operation in
        match send ~max_size:65536 ~meth ~url ~headers:(headers token) ~body with
        | Ok (status, _, content) -> Ok (status, content)
        | Error _ -> Error ()
      in
      Ok (Forge_watch_http.wrap ~on_send:note_poll_send ~now:Unix.gettimeofday get, renew)

let poll_reporter ~log =
  let failures = Hashtbl.create 16 in
  fun (sub : Store.subscription) result ->
    let warning =
      match result with
      | `Completed (Ok () | Error (Watch.Denied | Watch.Storage Store.Revoked))
        ->
          None
      | `Completed (Error (Watch.Storage Store.Limit)) ->
          Some "event history limit reached; watch stopped"
      | `Completed (Error (Watch.Storage (Store.Invalid | Store.Storage))) ->
          Some "unable to record watch events"
      | `Completed (Error Watch.Forge_failed) ->
          Some "unable to complete forge read"
      | `Timed_out -> Some "poll timed out"
      | `Unexpected -> Some "unable to complete watch poll"
    in
    let watch = Store.id sub.watch in
    match warning with
    | None -> Hashtbl.remove failures watch
    | Some warning when Hashtbl.find_opt failures watch <> Some warning ->
        Hashtbl.replace failures watch warning;
        log ("mesh-web: forge watch " ^ watch ^ ": " ^ warning)
    | Some _ -> ()

let session_info (backend : Forge_watch_route.backend) = backend.session_info

(* The incarnations of a successful PTY host list (name and creation stamp):
   [None] when the list failed or is not valid, so that nothing is purged.
   The time is taken before the request, as agent mail does: an incarnation
   created at or after it cannot be in the reply, so its absence proves
   nothing and it is kept for a later pass (its request may already be
   stored). *)
let present (identity : G4_routes.backends) =
  let listed_at = Wall_clock.now () in
  match identity.host (`Assoc [ ("op", `String "list") ]) with
  | Host_request.Reply (`List items) when List.for_all G4_routes.valid_item items ->
      let get = Mesh_project_reads.Pyjson.get in
      let listed =
        List.filter_map
          (fun item ->
            match (get item "name", Option.bind (get item "created") Mesh_mail_ids.Stamp.of_json) with
            | Some (`String name), Some created -> Some (name, created)
            | _ -> None)
          items
      in
      Some
        (fun (recipient : Identity.t) ->
          Mesh_mail_ids.Stamp.to_float recipient.created >= listed_at
          || List.exists
            (fun (name, created) ->
              name = Mesh_mail_ids.Name.to_string recipient.name
              && Mesh_mail_ids.Stamp.equal created recipient.created)
            listed)
  | Host_request.Reply _ | Host_request.Refused _ | Host_request.Refused_not_text
  | Host_request.Unreachable ->
      None

let prepare ~sw ~clock ~conf_dir ~(identity : G4_routes.backends) ~wake ~execute
    ?(offers = fun () -> Some [])
    ?(renew = fun _ ~token:_ -> Error ())
    ?(with_read = fun _ read -> read ())
    ?(is_serialized = fun _ -> false)
    ?(now = Unix.gettimeofday) ?(auto_approve = Off) ?(log = prerr_endline)
    ?(publish_settings = fun _ -> ()) () =
  let ( let* ) = Result.bind in
  let tokens_dir = tokens_dir conf_dir in
  let* connector =
    connector ()
    |> Result.map_error (fun () -> "Unable to activate the forge watch connector")
  in
  let* store =
    identity.blocking (fun () -> Store.open_store (store_path conf_dir))
    |> Result.map_error (fun _ -> "Unable to open the forge watch store")
  in
  Eio.Switch.on_release sw (fun () -> Store.close store);
  let granted ~recipient ~binding =
    match identity.blocking (fun () -> Store.granted store ~recipient ~binding) with
    | Ok grant -> grant
    | Error _ -> None
  in
  let connected = Hashtbl.create 32 in
  let grant_key (grant : Store.grant) = (grant.grant_id, grant.activation) in
  let install = connect connector ~clock ~tokens_dir ~identity ~granted ~execute ~with_read in
  let connect grant =
    if install grant then Hashtbl.replace connected (grant_key grant) grant
  in
  let disconnect grant =
    disconnect connector grant;
    Hashtbl.remove connected (grant_key grant)
  in
  let reconcile_connector () =
    match identity.blocking (fun () -> Store.grants store) with
    | Error _ -> ()
    | Ok granted_rows ->
        let current = Hashtbl.create (List.length granted_rows) in
        List.iter (fun grant -> Hashtbl.replace current (grant_key grant) ()) granted_rows;
        Hashtbl.to_seq_values connected |> List.of_seq
        |> List.iter (fun (grant : Store.grant) ->
            if not (Hashtbl.mem current (grant_key grant)) then
              (* A resumed watch may have connected after the snapshot. *)
              match identity.blocking (fun () ->
                        Store.granted store ~recipient:grant.incarnation ~binding:grant.request) with
              | Ok (Some latest) when grant_key latest = grant_key grant -> ()
              | Ok _ -> disconnect grant
              | Error _ -> ())
  in
  let load_subscriptions () =
    identity.blocking (fun () -> Store.subscriptions store)
  in
  (* Boot reconciliation: a watch without a granted row (one of a version 2
     store, or whose grant was purged) is revoked; every granted pair is
     connected and its watch may notify. *)
  let* () =
    identity.blocking (fun () -> Store.revoke_ungranted store)
    |> Result.map_error (fun _ -> "Unable to recover forge watches")
  in
  let* grants =
    identity.blocking (fun () -> Store.grants store)
    |> Result.map_error (fun _ -> "Unable to recover forge watches")
  in
  List.iter connect grants;
  let* subscriptions =
    load_subscriptions ()
    |> Result.map_error (fun _ -> "Unable to recover forge watches")
  in
  let rec reconcile = function
    | [] -> Ok ()
    | (sub : Store.subscription) :: rest ->
        let* () =
          identity.blocking (fun () -> Store.decide_notices store sub.watch ~allow:true)
          |> Result.map_error (fun _ -> "Unable to apply forge watch consent")
        in
        reconcile rest
  in
  let* () = reconcile subscriptions in
  let notice_consent ~recipient ~binding =
    Some (Option.is_some (granted ~recipient ~binding))
  in
  let live recipient =
    match identity.host (`Assoc [ ("op", `String "list") ]) with
    | Host_request.Reply data -> (
        match G4_routes.mail_live data with
        | Ok live ->
            List.exists
              (fun item ->
                Option.fold ~none:false ~some:(Identity.equal recipient)
                  (G4_routes.identity_json item))
              live
        | Error () | (exception Invalid_argument _) -> false)
    | Host_request.Refused _ | Host_request.Refused_not_text
    | Host_request.Unreachable ->
        false
  in
  let hooks = hooks ~now ~store ~granted ~live ~connect ~identity ~connector in
  let report = poll_reporter ~log in
  (* Wake the recipient for the unread notices of [sub]: those of a granted
     watch, or, with [~stopped_at_limit], of a watch stopped because its
     event history is full, whose stop notice the agent must still read. *)
  let wake_for ?(stopped_at_limit = false) (sub : Store.subscription) =
    Option.iter
      (fun wake ->
        try
          Mail_wake.connector_notice wake ~recipient:sub.recipient
            ~reserve:(fun () ->
              if
                (not stopped_at_limit)
                && notice_consent ~recipient:sub.recipient ~binding:sub.binding
                   <> Some true
              then None
              else
                match
                  identity.blocking (fun () ->
                      Store.claim_notice_wake store sub.watch
                        ~now:(Unix.gettimeofday ()))
                with
                | Ok batch -> batch
                | Error _ -> None)
            ~defer:(fun ids token ->
              ignore
                (identity.blocking (fun () ->
                     Store.defer_notice_wake store sub.watch ~token ids)))
        with
        | Eio.Cancel.Cancelled _ as error -> raise error
        | _ -> ())
      wake
  in
  let attempt = ref 0 in
  let last_attempts = ref (Hashtbl.create 16) in
  let poll (sub : Store.subscription) =
    let sent = ref false in
    let on_send () =
      if not !sent then (
        sent := true;
        incr attempt;
        Hashtbl.replace !last_attempts sub.watch !attempt)
    in
    let outcome =
      try
        let timeout = 45. in
        let deadline = Eio.Time.now clock +. timeout in
        match
          Eio.Time.with_timeout clock timeout (fun () ->
              Eio.Fiber.with_binding poll_deadline deadline (fun () ->
                  Eio.Fiber.with_binding poll_send on_send (fun () ->
                      Ok (Watch.poll ~now hooks store sub))))
        with
        | Ok result -> `Completed result
        | Error `Timeout -> `Timed_out
      with
      | Eio.Cancel.Cancelled _ as error -> raise error
      | _ -> `Unexpected
    in
    report sub outcome;
    (* An earlier notice can still wake its recipient after an upstream
       timeout. The wake transports apply their own delivery deadlines. *)
    wake_for sub
  in
  let session_info (initial : Session_info_route.session) =
    match initial.mail_identity with
    | None -> (fun _ -> [])
    | Some recipient ->
        match identity.blocking (fun () -> Store.displays store ~recipient) with
        | Error _ | Ok [] -> (fun _ -> [])
        | Ok prepared ->
            fun (latest : Session_info_route.session) ->
              (* The host derives this fact from its final live PTY listing.
                 A launch notice can change eligibility in the same incarnation. *)
              if not (Option.fold ~none:false ~some:(Identity.equal recipient)
                        latest.mail_identity) then []
              else if not (Store.displays_current store ~recipient prepared) then []
              else
                let row (display : Store.display) =
                  let ( let* ) = Option.bind in
                  let* request, account = Forge_watch_provider.selection display.url in
                  let label, url = Mesh_forge_reads.display request.target in
                  let account = Option.map Mesh_forge_watch_api.account_name account in
                  let tooltip =
                    match display.cached with
                    | Some (saved : Store.display_title)
                      when saved.grant = display.grant_ref -> Some saved.title
                    | _ -> None
                  in
                  (* an active watch can be stopped, a stopped one resumed,
                     unless its event history is full *)
                  let control = Some display.grant_ref in
                  Some
                    { Host.Session_info.label; url; tooltip; account;
                      revoke = (if display.stopped then None else control);
                      resume =
                        (if display.stopped && not display.limit_reached && not display.restart_pending then control
                         else None);
                      automatic = display.auto;
                      not_watching_yet = not (display.stopped || display.watching);
                      limit_reached = display.limit_reached;
                      restart_pending = display.restart_pending }
                in
                List.filter_map row prepared
  in
  (* A lost incarnation may still be restored. Only prune after both an
     authoritative live list and a durable recovery snapshot are available. *)
  let purge () =
    match present identity with
    | None -> ()
    | Some present ->
        match offers () with
        | None -> ()
        | Some restorable ->
            let present recipient =
              present recipient || List.exists (Identity.equal recipient) restorable
            in
            match identity.blocking (fun () -> Store.purge_absent store ~present) with
            | Ok removed -> List.iter disconnect removed
            | Error _ -> ()
  in
  let poll_once () =
    purge ();
    (* Baselines and polls can revoke a grant by exceeding the event limit. *)
    reconcile_connector ();
    match load_subscriptions () with
    | Ok active ->
        (* Failed reads retain their deadlines. Among ties, prioritize watches
           that have waited longest to send a request, even across paused ticks. *)
        let previous = !last_attempts in
        let attempts = Hashtbl.create (List.length active) in
        List.iter
          (fun (sub : Store.subscription) ->
            Option.iter (Hashtbl.add attempts sub.watch)
              (Hashtbl.find_opt previous sub.watch))
          active;
        last_attempts := attempts;
        let last_attempt watch =
          Option.value ~default:0 (Hashtbl.find_opt attempts watch)
        in
        let compare (a : Store.subscription) (b : Store.subscription) =
          let by_deadline = Float.compare a.next_poll b.next_poll in
          if by_deadline <> 0 then by_deadline
          else Int.compare (last_attempt a.watch) (last_attempt b.watch)
        in
        let batches = poll_batches ~compare active in
        (* Order before authorizing or reconciling receipts, since those
           operations can yield before the outbound host lock is acquired. *)
        let serialized_host (sub : Store.subscription) =
          Option.bind (Forge_watch_provider.selection sub.binding) (fun (request, _) ->
              match api_routes (Uri.of_string request.binding) with
              | Some { host; _ } when is_serialized host -> Some host
              | _ -> None)
        in
        List.iter (iter_poll_batch ~serialized_host poll) batches;
        (* Then the watches stopped at the event limit, by this pass or by a
           baseline read, whose notices are unread: the stop notice wakes
           the agent as any notice does. *)
        (match identity.blocking (fun () -> Store.limit_subscriptions store) with
         | Ok stopped -> List.iter (wake_for ~stopped_at_limit:true) stopped
         | Error _ -> ())
    | Error _ -> ()
  in
  let spawn f =
    Eio.Fiber.fork ~sw (fun () ->
        try f () with
        | Eio.Cancel.Cancelled _ as error -> raise error
        | _ -> ())
  in
  Ok
    ( {
        Forge_watch_route.identity;
        store;
        hooks;
        notice_consent;
        session_info;
        wake;
        credential = credential ~tokens_dir;
        credentials =
          Forge_watch_credentials.make ~tokens_dir ~read:(token ~tokens_dir) ~now ~identity renew;
        settings = Forge_watch_settings.make
            ~path:(Filename.concat (Filename.dirname tokens_dir) "accounts.json");
        expiry = Forge_watch_expiry.make
            ~path:(Filename.concat (Filename.dirname tokens_dir) "expiry-reminders.json");
        auto_approve = covers auto_approve;
        auto_approve_on = auto_approve <> Off;
        publish_settings;
        live;
        connect;
        disconnect;
        spawn;
        now = Unix.gettimeofday;
      },
      poll_once )

let expiry_once ?(can_notify = fun () -> true) (backend : Forge_watch_route.backend) notify =
  Forge_watch_expiry.retry_pending_sync backend.expiry;
  if can_notify () then List.iter
    (fun (item : Forge_watch_credentials.selection) ->
      if item.host = Forge_watch_credentials.Gitlab && can_notify () then
        match backend.credentials.inspect_gitlab ~account:item.account ~revision:item.revision with
        | Some { active = true; self_rotate = false; expires_at = Some expiry; _ } ->
            let account = { Forge_watch_expiry.host = "gitlab.com";
                            alias = Option.map Mesh_forge_watch_api.account_name item.account } in
            (match Forge_watch_expiry.warnings backend.expiry ~now:(backend.now ())
                     ~account ~expiry_date:expiry with
            | [] -> ()
            | warning :: _ ->
                let threshold = Forge_watch_expiry.threshold_name warning.threshold in
                let message = `Assoc [ ("title", `String "GitLab token expiry");
                  ("body", `String (Printf.sprintf "GitLab token expires at midnight UTC on %s (%s remaining)."
                    expiry threshold));
                  ("kind", `String "forge-expiry"); ("expiry", `String expiry);
                  ("threshold", `String threshold); ("id", `String "") ] in
                (match Forge_watch_expiry.recipients backend.expiry ~account ~expiry_date:expiry warning.threshold with
                | None -> ()
                | Some already_sent ->
                    let on_sent key = Result.is_ok (Forge_watch_expiry.mark_recipient backend.expiry
                        ~account ~expiry_date:expiry warning.threshold key) in
                    if notify ~already_sent ~on_sent message then
                      ignore (Forge_watch_expiry.mark_sent backend.expiry ~account ~expiry_date:expiry
                                warning.threshold)))
        | Some _ | None -> ())
    (backend.credentials.list ())

let start ~sw ~net ~clock ~conf_dir ~identity ~wake ~auto_approve ~offers ~publish_settings
    ?(log = prerr_endline) ?(can_notify = fun () -> false)
    ?(notify = fun ~already_sent:_ ~on_sent:_ _ -> false) () =
  let ( let* ) = Result.bind in
  let* (execute, with_read, is_serialized), renew = https ~net ~clock in
  let* backend, poll_once =
    prepare ~sw ~clock ~conf_dir ~identity ~wake ~execute ~renew ~with_read ~offers
      ~is_serialized ~auto_approve ~publish_settings ()
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      while true do
        poll_once ();
        Eio.Time.sleep clock 60.
      done);
  (* Metadata requests can wait for the forge's network timeout, independently
     of the deadline-ordered polling and receipt processing above. The
     Configuration endpoint still retrieves its metadata on demand. *)
  Eio.Fiber.fork_daemon ~sw (fun () ->
      while true do
        (try expiry_once ~can_notify backend notify with
        | Eio.Cancel.Cancelled _ as error -> raise error
        | _ -> log "mesh-web: forge expiry reminder scan failed");
        Eio.Time.sleep clock 60.
      done);
  Ok backend

(* Forge watch at mesh-web start: create an empty store if necessary and run
   when <conf>/forge-watch/tokens/ is a private directory of this user. The former configuration file
   is never opened. Each outcome is logged and sets the owner's listing
   [forgeWatch] value. Only a running watch provides pending requests. *)
let enable ~sw ~net ~clock ~conf_dir ~identity ~wake ~offers ~getenv ?(log = prerr_endline)
    ?(can_notify = fun () -> false)
    ?(notify = fun ~already_sent:_ ~on_sent:_ _ -> false) ~provide () =
  if getenv "MESH_FORGE_WATCH_CONFIG" <> None then
    log
      "mesh-web: MESH_FORGE_WATCH_CONFIG is ignored: forge watch requests are \
       approved in the page and credentials are read from \
       forge-watch/tokens/<host>";
  let disabled (notice, reason) =
    log ("mesh-web: forge watch disabled: " ^ reason);
    provide ~requests:None
      ~settings:(`Assoc [ ("enabled", `Bool false); ("autoApprove", `Bool false);
                          ("startupNotice", `String notice) ]);
    None
  in
  match initialize_tokens (tokens_dir conf_dir) with
  | Error reason -> disabled reason
  | Ok () -> (
      let auto_approve, warning =
        auto_approve_setting (getenv "MESH_FORGE_WATCH_AUTO_APPROVE")
      in
      Option.iter log warning;
      let requests = ref None in
      let publish_settings settings = provide ~requests:!requests ~settings in
      match start ~sw ~net ~clock ~conf_dir ~identity ~wake ~auto_approve ~offers
              ~log ~can_notify ~notify ~publish_settings () with
      | Error message -> disabled ("startup-failed", message)
      | Ok (backend : Forge_watch_route.backend) ->
          let settings = Forge_watch_route.settings backend in
          log
            (if Yojson.Safe.Util.member "autoApprove" settings = `Bool true then
               "mesh-web: forge watch enabled (requests may be approved automatically)"
             else "mesh-web: forge watch enabled");
          requests := Some (fun () ->
            Forge_watch_route.requests backend |> Result.map_error ignore);
          publish_settings settings;
          Some backend)
