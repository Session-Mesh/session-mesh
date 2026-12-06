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

type entry = {
  recipient : Identity.t;
  request : string;
  token_file : string;
  allow_notices : bool;
  poll : token:string -> http -> (string option * Store.occurrence list, unit) result;
}

let poll_batch_size = 16

let poll_batches ~cursor items =
  let length = List.length items in
  if length = 0 then (0, [])
  else
    let offset = cursor mod length in
    let rec take n acc = function
      | rest when n <= 0 -> (List.rev acc, rest)
      | [] -> (List.rev acc, [])
      | item :: rest -> take (n - 1) (item :: acc) rest
    in
    let before, after = take offset [] items in
    let ordered = after @ before in
    let rec chunks acc = function
      | [] -> List.rev acc
      | rest ->
          let batch, remaining = take poll_batch_size [] rest in
          chunks (batch :: acc) remaining
    in
    ((offset + poll_batch_size) mod length, chunks [] ordered)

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

let entry = function
  | `Assoc fields -> (
      match List.sort compare fields with
      | [
       ("allow_notices", `Bool allow_notices);
       ("recipient", identity);
       ("request", `String request);
       ("token_file", `String token_file);
      ]
        when String.length request <= 1024
             && not (Filename.is_relative token_file) -> (
          match
            ( Identity.of_json identity,
              Forge_watch_provider.make (Uri.of_string request) )
          with
          | Some recipient, Some poll ->
              Ok { recipient; request; token_file; allow_notices; poll }
          | _ -> Error ())
      | _ -> Error ())
  | _ -> Error ()

let load path =
  match private_read ~max_size:65536 path with
  | Error () -> Error "Unable to read the private forge watch configuration"
  | Ok text -> (
      match Yojson.Safe.from_string text with
      | `List entries when List.length entries <= 128 ->
          let rec loop acc = function
            | [] -> Ok (List.rev acc)
            | item :: rest -> (
                match entry item with
                | Ok item
                  when not
                         (List.exists
                            (fun other ->
                              other.request = item.request
                              && Identity.equal other.recipient item.recipient)
                            acc) ->
                    loop (item :: acc) rest
                | Ok _ | Error () ->
                    Error "Invalid or duplicate forge watch grant")
          in
          loop [] entries
      | _ | (exception Yojson.Json_error _) ->
          Error "Invalid forge watch configuration")

let find entries ~recipient ~binding =
  List.find_opt
    (fun e -> e.request = binding && Identity.equal e.recipient recipient)
    entries

let current_grant entries entry =
  match find entries ~recipient:entry.recipient ~binding:entry.request with
  | Some grant when grant.token_file = entry.token_file -> Some grant
  | _ -> None

let token entry =
  match private_read ~max_size:4096 entry.token_file with
  | Error () -> Error ()
  | Ok data ->
      let token = String.trim data in
      if
        token = "" || not (String.for_all (fun c -> c >= '!' && c <= '~') token)
      then Error ()
      else Ok token

module Host = Mesh_connector_host

let digest value = Digestif.SHA256.(to_hex (digest_string value))
let connector_id = "org.session-mesh.forge-watch"
let action = connector_id ^ ".read"
let connector_digest = digest (connector_id ^ "/1")

let api_routes uri =
  match (Uri.host uri, String.split_on_char '/' (Uri.path uri)) with
  | Some host, [ ""; owner; repo; "pull"; number ] ->
      let host, prefix =
        if host = "github.com" then ("api.github.com", "") else (host, "/api/v3")
      in
      let repo = prefix ^ "/repos/" ^ owner ^ "/" ^ repo in
      let pull = repo ^ "/pulls/" ^ number
      and issue = repo ^ "/issues/" ^ number in
      Some
        ( host,
          pull,
          [
            issue ^ "/comments";
            pull ^ "/comments";
            pull ^ "/reviews";
            issue ^ "/events";
          ] )
  | Some host, "" :: rest -> (
      match List.rev rest with
      | number :: "merge_requests" :: "-" :: project ->
          let project = String.concat "%2F" (List.rev project) in
          let mr =
            "/api/v4/projects/" ^ project ^ "/merge_requests/" ^ number
          in
          Some (host, mr, [ mr ^ "/discussions"; mr ^ "/resource_state_events" ])
      | _ -> None)
  | _ -> None

let scoped_execute ~request execute ~meth ~url ~headers ~body =
  let uri = Uri.of_string url in
  let page_query =
    match List.sort compare (Uri.query uri) with
    | [ ("page", [ number ]); ("per_page", [ "100" ]) ] ->
        Option.fold ~none:false
          ~some:(fun n -> n >= 1 && n <= 100 && string_of_int n = number)
          (int_of_string_opt number)
    | _ -> false
  in
  let allowed =
    match api_routes (Uri.of_string request) with
    | None -> false
    | Some (host, target, listings) ->
        Uri.host uri = Some host
        && ((Uri.path uri = target && Uri.query uri = [])
           || (List.mem (Uri.path uri) listings && page_query))
  in
  if
    allowed && meth = "GET" && body = None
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
    if List.for_all allowed_header headers then
      execute ~meth ~url ~headers ~body
    else Error "Invalid forge request header"
  else Error "Forge request outside the configured scope"

let scope entry =
  let project = digest entry.request in
  {
    Host.Policy.subject =
      digest (Yojson.Safe.to_string (Identity.to_json entry.recipient));
    project;
    resource = project;
  }

let encode (title, (events : Store.occurrence list)) =
  `List [ (match title with None -> `Null | Some value -> `String value); `List
    (List.map
       (fun (e : Store.occurrence) -> `List [ `String e.key; `String e.text ])
       events) ]

let decode ~grant = function
  | `List [ title; `List events ] ->
      let rec loop acc = function
        | [] -> Ok (List.rev acc)
        | `List [ `String key; `String text ] :: rest ->
            loop ({ Store.key; text } :: acc) rest
        | _ -> Error ()
      in
      let observation display_title =
        Result.map (fun events -> { Watch.events; display_title }) (loop [] events)
      in
      (match title with
       | `Null -> observation None
       | `String title -> observation (Some { Store.grant; title })
       | _ -> Error ())
  | _ -> Error ()

let connector ~entries ~current ~(identity : G4_routes.backends) ~execute =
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
  let rec grant = function
    | [] -> Ok host
    | entry :: rest ->
        let execute_read _ =
          let* token =
            match current entry with
            | Some _ -> identity.blocking (fun () -> token entry)
            | None -> Error ()
          in
          let execute ~meth ~url ~headers ~body =
            match current entry with
            | None -> Error "Forge watch revoked"
            | Some _ ->
                scoped_execute ~request:entry.request execute ~meth ~url
                  ~headers ~body
          in
          let* result = entry.poll ~token execute in
          match current entry with
          | None -> Error ()
          | Some _ -> Ok (encode result)
        in
        let* () =
          Host.grant_read host ~digest:connector_digest ~action (scope entry)
            execute_read
          |> Result.map_error (fun _ -> ())
        in
        grant rest
  in
  grant entries

let hooks ~store ~entries ~current ~live ~(identity : G4_routes.backends)
    ~connector =
  let authorize ~recipient ~binding =
    Option.is_some (Option.bind (find entries ~recipient ~binding) current)
    && live recipient
  in
  let read ~recipient ~binding =
    match find entries ~recipient ~binding with
    | None -> Error ()
    | Some entry -> (
        match
          Host.read connector ~digest:connector_digest ~action (scope entry)
            `Null
        with
        | Error _ -> Error ()
        | Ok events -> decode ~grant:(digest entry.token_file) events)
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
      let get ~meth ~url ~headers ~body =
        let uri = Uri.of_string url in
        if
          meth <> "GET" || body <> None
          || Uri.scheme uri <> Some "https"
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
                      Cohttp_eio.Client.get client ~sw ~headers uri
                    in
                    if Http.Response.status response <> `OK then
                      Error "Forge request failed"
                    else
                      Eio.Buf_read.parse Eio.Buf_read.take_all
                        ~max_size:(2 * 1024 * 1024)
                        body
                      |> Result.map_error (fun _ -> "Forge response too large")))
          with
          | Eio.Cancel.Cancelled _ as error -> raise error
          | _ -> Error "Forge request failed"
      in
      Ok get

let poll_reporter ~log =
  let failures = Hashtbl.create 16 in
  fun (sub : Store.subscription) result ->
    let warning =
      match result with
      | `Completed (Ok () | Error (Watch.Denied | Watch.Storage Store.Revoked))
        ->
          None
      | `Completed (Error (Watch.Storage Store.Limit)) ->
          Some "storage limit reached; no new events recorded"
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

let prepare ~sw ~clock ~conf_dir ~(identity : G4_routes.backends) ~wake ~execute
    path =
  let ( let* ) = Result.bind in
  let* entries = identity.blocking (fun () -> load path) in
  let current entry =
    match identity.blocking (fun () -> load path) with
    | Error _ -> None
    | Ok entries -> current_grant entries entry
  in
  let* connector =
    connector ~entries ~current ~identity ~execute
    |> Result.map_error (fun () ->
        "Unable to activate the forge watch connector")
  in
  let store_path =
    Filename.concat (Filename.concat conf_dir "forge-watch") "watch.sqlite3"
  in
  let* store =
    identity.blocking (fun () -> Store.open_store store_path)
    |> Result.map_error (fun _ -> "Unable to open the forge watch store")
  in
  Eio.Switch.on_release sw (fun () -> Store.close store);
  let load_subscriptions () =
    identity.blocking (fun () -> Store.subscriptions store)
  in
  let* subscriptions =
    load_subscriptions ()
    |> Result.map_error (fun _ -> "Unable to recover forge watches")
  in
  let notice_consent ~recipient ~binding =
    let permitted =
      Option.fold ~none:false
        ~some:(fun entry ->
          entry.allow_notices
          && Option.fold ~none:false
               ~some:(fun latest -> latest.allow_notices)
               (current entry))
        (find entries ~recipient ~binding)
    in
    Some permitted
  in
  let apply sub =
    let configured =
      find entries ~recipient:sub.Store.recipient ~binding:sub.binding
    in
    let decision =
      notice_consent ~recipient:sub.recipient ~binding:sub.binding
    in
    identity.blocking (fun () ->
        match configured with
        | None -> Store.revoke store sub.watch
        | Some _ ->
            Store.decide_notices store sub.watch ~allow:(decision = Some true))
  in
  let rec reconcile = function
    | [] -> Ok ()
    | sub :: rest ->
        let* () =
          apply sub
          |> Result.map_error (fun _ -> "Unable to apply forge watch consent")
        in
        reconcile rest
  in
  let* () = reconcile subscriptions in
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
  let hooks = hooks ~store ~entries ~current ~live ~identity ~connector in
  let report = poll_reporter ~log:prerr_endline in
  let poll (sub : Store.subscription) =
    let outcome =
      try
        match
          Eio.Time.with_timeout clock 45. (fun () ->
              Ok (Watch.poll hooks store sub))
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
    Option.iter
      (fun wake ->
        try
          Mail_wake.connector_notice wake ~recipient:sub.recipient
            ~reserve:(fun () ->
              if
                notice_consent ~recipient:sub.recipient ~binding:sub.binding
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
  let available recipient =
    List.exists
      (fun entry ->
        Identity.equal entry.recipient recipient
        && Option.is_some (current entry))
      entries
  in
  let poll_cursor = ref 0 in
  let session_info (initial : Session_info_route.session) =
    match initial.mail_identity with
    | None -> (fun _ -> [])
    | Some recipient ->
        match identity.blocking (fun () -> Store.active_displays store ~recipient) with
        | Error _ | Ok [] -> (fun _ -> [])
        | Ok prepared ->
            fun (latest : Session_info_route.session) ->
              (* The host derives this fact from its final live PTY listing.
                 A launch notice can change eligibility in the same incarnation. *)
              if not (Option.fold ~none:false ~some:(Identity.equal recipient)
                        latest.mail_identity) then []
              else
                match load path with
                | Ok grants when Store.displays_current store ~recipient prepared ->
                    let row (binding, cached) =
                      let ( let* ) = Option.bind in
                      let* initial_grant = find entries ~recipient ~binding in
                      let* grant = current_grant grants initial_grant in
                      let* target = Forge_watch_provider.target (Uri.of_string binding) in
                      let label, url = Mesh_forge_reads.display target in
                      let tooltip =
                        match cached with
                        | Some (saved : Store.display_title)
                          when saved.grant = digest grant.token_file -> Some saved.title
                        | _ -> None
                      in
                      Some { Host.Session_info.label; url; tooltip }
                    in
                    List.filter_map row prepared
                | Ok _ | Error _ -> []
  in
  let poll_once () =
    match load_subscriptions () with
    | Ok active ->
        let next_cursor, batches = poll_batches ~cursor:!poll_cursor active in
        poll_cursor := next_cursor;
        List.iter (Eio.Fiber.List.iter poll) batches
    | Error _ -> ()
  in
  Ok
    ( {
        Forge_watch_route.identity;
        store;
        hooks;
        notice_consent;
        available;
        session_info;
        wake;
      },
      poll_once )

let start ~sw ~net ~clock ~conf_dir ~identity ~wake path =
  let ( let* ) = Result.bind in
  let* execute = https ~net ~clock in
  let* backend, poll_once =
    prepare ~sw ~clock ~conf_dir ~identity ~wake ~execute path
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      while true do
        poll_once ();
        Eio.Time.sleep clock 60.
      done);
  Ok backend
