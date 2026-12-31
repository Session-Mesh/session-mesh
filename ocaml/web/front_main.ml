(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The body of mesh-web, the front server. It listens where server.py would (MESH_HOST,
   MESH_PORT), answers its own and the native routes, and forwards every other
   request to server.py started with MESH_FRONT=1, on its Unix socket. Opt-in:
   nothing starts it by default. *)

let usage () =
  prerr_endline "usage: mesh-web STATIC_DIR";
  exit 2

(* The mailbox: one per process, shared by the G4 read routes and the wake
   owner (its lock and its pruning hold are the process's). [offers] is
   respawn.mail_offers: the listing producer's files, once there are some. *)
let mailbox ~offers (config : Front_env.t) =
  Mesh_agent_mail.create
    {
      Mesh_agent_mail.file = Filename.concat config.conf_dir "agent-mail.json";
      now = Wall_clock.now;
      token = Mesh_agent_mail.default_token;
      offers;
    }

(* Groups G4 and G7a: the routes the front answers (G4_routes, G7a_routes). *)
let native_g4_g7a ~net ~clock ~mgr ~install_dir ~mail (config : Front_env.t) =
  let pty = Term_session.unix_pty ~net config.pty_socket in
  G4_routes.routes
    {
      G4_routes.host = (fun body -> Host_request.request pty ~clock body);
      mail;
      blocking = (fun f -> Eio_unix.run_in_systhread ~label:"agent-mail" f);
    }
  @ G7a_routes.routes
      (G7a_routes.real_backends ~clock ~mgr ~pty ~getenv:Sys.getenv_opt
         ~install_dir ~conf_dir:config.conf_dir
         ~proxy_trust:
           (if config.trust_proxy then
              Mesh_server_auth.Origin.Trust_forwarded_host
            else Mesh_server_auth.Origin.Keep_host_proxies_only))

type history_resume =
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  install_dir:string ->
  history:History_web.t ->
  accounts:History_accounts.t ->
  Route_handler.native list

type extra_native =
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  Route_handler.native list

(* The agent mail wakes on the hub (Mail_wake, Mail_routes): the test server
   only, while server.py's dispatcher owns the mailbox's wakes. *)
let native_mail_wake ~sw ~net ~clock ~mgr ~install_dir ~mail ~account_home
    (config : Front_env.t) hub =
  let pty = Term_session.unix_pty ~net config.pty_socket in
  let host body = Host_request.request pty ~clock body in
  let effects = Front_state.effects hub in
  let claude =
    Claude_poster.create
      {
        Claude_poster.directory =
          Claude_poster.wake_directory ~pty_socket:config.pty_socket;
        confirm_seconds = Claude_poster.confirm_seconds Sys.getenv_opt;
        clock = Wall_clock.now;
        send =
          (fun ~path line ->
            (* _send: false only when the connection failed (1 s) *)
            Eio.Switch.run @@ fun sw ->
            match
              Eio.Time.with_timeout clock 1.0 (fun () ->
                  Ok (Eio.Net.connect ~sw net (`Unix path)))
            with
            | exception (Eio.Cancel.Cancelled _ as c) -> raise c
            | exception _ -> false
            | Error `Timeout -> false
            | Ok flow ->
                (try
                   ignore
                     (Eio.Time.with_timeout clock 1.0 (fun () ->
                          Ok (Eio.Flow.copy_string line flow)))
                 with
                | Eio.Cancel.Cancelled _ as c -> raise c
                | _ -> ());
                (try Eio.Flow.close flow with
                | Eio.Cancel.Cancelled _ as c -> raise c
                | _ -> ());
                true);
      }
  in
  let codex =
    Codex_wake.create
      {
        Codex_wake.conf_dir = config.conf_dir;
        getenv = Sys.getenv_opt;
        host_list =
          (fun () ->
            match host (`Assoc [ ("op", `String "list") ]) with
            | Host_request.Reply (`List _ as l) -> (
                match G4_routes.mail_live l with
                | exception Invalid_argument _ -> None
                | Ok _ -> Some l
                | Error () -> None)
            | Host_request.Reply _ | Host_request.Refused _
            | Host_request.Refused_not_text | Host_request.Unreachable ->
                None);
        blocking = (fun f -> Eio_unix.run_in_systhread ~label:"codex-queue" f);
        account_home;
        log = (fun line -> print_endline line);
      }
  in
  let wake =
    Mail_wake.create
      {
        environment = { home = Mesh_pycompat.expanduser ~environ:Sys.getenv_opt "~"; cache_dir = None; getenv = Sys.getenv_opt };
        Mail_wake.hub;
        mail;
        host;
        blocking = (fun f -> Eio_unix.run_in_systhread ~label:"agent-mail" f);
        mono = effects.mono;
        within =
          (fun seconds f ->
            match Eio.Time.with_timeout clock seconds (fun () -> Ok (f ())) with
            | Ok () -> true
            | Error `Timeout -> false);
        log = (fun line -> print_endline line);
        claude;
        codex;
      }
  in
  Mail_wake.start ~sw wake;
  let flow_record event =
    match
      G7a_routes.flow_write ~clock ~mgr ~getenv:Sys.getenv_opt ~install_dir
        ~conf_dir:config.conf_dir event
    with
    | G7a_routes.Answered { code = 0; _ } -> ()
    | G7a_routes.Answered _ | G7a_routes.No_answer ->
        print_endline "flow: unable to record event"
  in
  (wake, Mail_routes.routes { Mail_routes.wake; host; flow_record })

(* The push notifier's state (Push_owner, Push_routes), with the HTTPS client
   (Push_https) and, given a listing, the notifier (Push_watcher): mesh-web
   gives it the native listing's round; server.py behind it runs no notifier. *)
let push_owner ~net ~clock (config : Front_env.t) =
  let https = Push_https.create ~net ~clock ~log:print_endline in
  Push_owner.create
    {
      Push_owner.conf_dir = config.conf_dir;
      getenv = Sys.getenv_opt;
      post = Push_https.post https;
      random = Mesh_webpush.Webpush.Files.urandom;
      now = Wall_clock.now;
      log = print_endline;
    }

let push_routes ~sw ~net ~clock ?push_listing ~owner (config : Front_env.t) =
  (match push_listing with
  | Some listing when Push_owner.available owner ->
      Eio.Fiber.fork_daemon ~sw (fun () ->
          Push_watcher.run
            {
              Push_watcher.owner;
              listing;
              sleep = Eio.Time.sleep clock;
              now = Wall_clock.now;
              log = print_endline;
            })
  | Some _ | None -> ());
  let act =
    Option.map
      (fun listing ->
        {
          Push_routes.mesh =
            (fun () ->
              match listing () with
              | Some (`Assoc fields) -> (
                  match List.assoc_opt "mesh" fields with
                  | Some (`List rows) -> Some rows
                  | _ -> Some [])
              | Some _ | None -> None);
          type_into =
            (fun ~name data ->
              Push_keystroke.type_into ~net ~clock ~pty_socket:config.pty_socket
                ~name data);
          log = print_endline;
        })
      push_listing
  in
  Push_routes.routes ?act owner

type owners = {
  hub : Front_state.t;
  describe : prune:bool -> Yojson.Safe.t list -> Yojson.Safe.t list;
  files : Listing_files.t;
  sessions : unit -> Front_state.listing;
  sessions_held : unit -> Front_state.listing;
  provide_session_requests : (unit -> Yojson.Safe.t option) -> unit;
  provide_history_newest : Listing_routes.newest_for -> unit;
  mail : Mesh_agent_mail.t;
  has_forge_watches : Mesh_mail_ids.Identity.t -> bool;
  transfer_forge_watches : old_:Mesh_mail_ids.Identity.t -> new_:Mesh_mail_ids.Identity.t -> (unit, Mesh_watch_store.error) result;
  config_hub : Front_config.t;
  view_accounts : View_accounts.t;
  accounts : G5_accounts_front.t;
  configuration : Config_routes.t option;
  install_dir : string;
  idle : Listing_idle.t;
}

type on_listing = owners -> extra_native

type owned = {
  routes : Route_handler.native list;
  start : unit -> unit;
  stop : unit -> unit;
}

let bounded_stop ~clock ~limit stop =
  match Eio.Time.with_timeout clock limit (fun () -> Ok (stop ())) with
  | Ok () -> `Stopped
  | Error `Timeout -> `Timed_out

type store_owner =
  owners -> sw:Eio.Switch.t -> env:Eio_unix.Stdenv.base -> config:Front_env.t -> owned

let run ?(argv = Sys.argv) ?(extra_native : extra_native option)
    ?(native_on_listing : on_listing option)
    ?(native_store_owner : (Front_env.t -> store_owner) option)
    ?(native_listing = false)
    ?native_history ?native_history_resume ?(native_wake = false) ?(native_push = false)
    ?push_listing
    ?(session_info_providers = [])
    ?(native_config = false) ?(native_signin = false) ?(native_dictation = false)
    ?(native_vibe_sweeper = false) ?(native_local_extension = false)
    ~native_events () =
  let static =
    match argv with
    | [| _; dir |] -> (
        match Static_policy.root dir with
        | Ok root -> root
        | Error message ->
            prerr_endline ("mesh-web: " ^ message);
            exit 2)
    | _ -> usage ()
  in
  match Front_env.read ~getenv:Sys.getenv_opt with
  | Error e ->
      prerr_endline ("mesh-web: " ^ Front_env.error_message e);
      exit 2
  | Ok config ->
      (* load_token, then GENERATION.current(), as server.py at import, before
         its store: the configuration directory made (or tightened to) 0700,
         the master token created whole and 0600 when no server has made it
         yet, the cookie generation at 0; every reader below finds them *)
      let warn m = prerr_endline ("mesh-web: " ^ m) in
      (match Master_token_file.ensure ~warn config.conf_dir with
      | Ok () -> ()
      | Error message ->
          prerr_endline ("mesh-web: cannot create the token: " ^ message);
          exit 2);
      Result.iter_error warn
        (Mesh_generation.read ~warn
           (Filename.concat config.conf_dir Mesh_generation.file_name));
      (* the owner of the session-request store next: its lock (a refusal is
         one line and exit status 75, before any port or banner) and its
         restart barrier *)
      let store_owner = Option.map (fun first -> first config) native_store_owner in
      let host = Front_env.Listen_host.to_string config.host in
      let port = Front_env.Port.to_int config.port in
      if not (Front_env.Listen_host.is_loopback config.host) then
        prerr_endline
          (Printf.sprintf
             "mesh-web: WARNING: listening on %S, outside loopback \
              (MESH_ALLOW_NON_LOOPBACK=1); the token and cookie travel in \
              clear unless a TLS proxy fronts every request"
             host);
      Eio_main.run @@ fun env ->
      Eio.Switch.run @@ fun sw ->
      let net = Eio.Stdenv.net env in
      let fs = Eio.Stdenv.fs env in
      let clock = Eio.Stdenv.clock env in
      let addresses =
        Eio.Net.getaddrinfo_stream ~service:(string_of_int port) net host
        |> List.filter (function `Tcp _ -> true | `Unix _ -> false)
      in
      if addresses = [] then (
        prerr_endline (Printf.sprintf "mesh-web: cannot resolve %S" host);
        exit 2);
      let sockets =
        List.map
          (fun address ->
            Eio.Net.listen ~sw ~reuse_addr:true ~backlog:128 net address)
          addresses
      in
      Printf.printf "mesh-web on http://%s:%d, forwarding to %s\n%!" host port
        (Front_env.Backend_socket.path config.backend);
      (* server.py's directory, which holds static/: where fsutil.helper_command
         looks for the work programs (<install dir>/bin) *)
      let install_dir =
        Filename.dirname (Unix.realpath (Static_policy.root_path static))
      in
      let hub = ref None in
      let describe = ref None in
      let files = ref None in
      let watch_pruning_held = ref true in
      let forge_store = ref None in
      let has_forge_watches recipient =
        Eio_unix.run_in_systhread ~label:"forge-watch-restore" (fun () ->
          let result = match !forge_store with
            | Some store -> Mesh_watch_store.has_recipient store recipient
            | None -> Forge_watch_runtime.has_existing ~conf_dir:config.conf_dir recipient in
          Result.value ~default:true result)
      in
      let transfer_forge_watches ~old_ ~new_ =
        Eio_unix.run_in_systhread ~label:"forge-watch-restore" (fun () ->
            match !forge_store with
            | Some store -> Mesh_watch_store.transfer_incarnation store ~old_ ~new_
            | None -> Forge_watch_runtime.transfer_existing ~conf_dir:config.conf_dir ~old_ ~new_)
      in
      let watch_offers () =
        match !files with
        | Some f when not !watch_pruning_held ->
            Eio_unix.run_in_systhread ~label:"forge-watch-offers" (fun () ->
                Option.map (List.filter_map Mesh_mail_ids.Identity.of_json)
                  (Listing_files.watch_offers f ~now:(Wall_clock.now ())))
        | _ -> None
      in
      (* the restore offers are the producer's snapshot file: nothing is pruned while there is no producer *)
      let mail =
        mailbox config ~offers:(fun () ->
            match !files with
            | None -> None
            | Some f ->
                Option.map (List.filter_map Mesh_mail_ids.Identity.of_json)
                  (Listing_files.mail_offers f ~now:(Wall_clock.now ())))
      in
      let sessions = ref None in
      let wake = ref None in
      (* the declared aliases, for the Codex wake: the view's cache, set once
         the configuration owner runs. Before then or during a refresh failure,
         keep the wake pending without using stale account data. *)
      let view_accounts = ref None in
      let account_home id =
        match !view_accounts with
        | None -> Error `Unavailable
        | Some view ->
            (match View_accounts.aliases_for_wake view with
            | Error `Unavailable -> Error `Unavailable
            | Ok aliases ->
                Ok (List.find_map
                  (fun (a : G5_aliases.Alias.t) ->
                    if (a.id :> string) = id then
                      Option.map
                        (fun (f : G5_ids.Folder.t) -> (f :> string))
                        (G5_aliases.Alias.folder a G5_env.Codex)
                    else None)
                  aliases))
      in
      let wake_trigger () = Option.iter Mail_wake.trigger !wake in
      let control = ref None in
      let artifact_changes = Artifact_changes.create
          ~notify:(fun () -> Option.iter Control_events.notify !control) in
      let idle = Listing_idle.create () in
      let state =
        if native_listing || native_events || native_wake then begin
          let h, base =
            if native_listing then begin
              let w =
                Front_listing_wiring.start ~idle ~wake_trigger ~mail ~sw ~env ~config
                  ~static_dir:(Static_policy.root_path static) ~install_dir
                  ~getenv:Sys.getenv_opt
              in
              describe := Some w.describe;
              files := Some w.files;
              (* __main__ holds the pruning until the first PTY list is read and the restore offers are saved
                 (a durable listing round releases it) *)
              Mesh_agent_mail.Maintenance.hold_pruning mail;
              w.provide_release_pruning (fun () ->
                  Mesh_agent_mail.Maintenance.release_pruning mail;
                  watch_pruning_held := false);
              sessions := Some w;
              (w.hub, w.routes)
            end
            else begin
              let effects =
                Front_state_effects.real ~net ~clock
                  ~pty_socket:config.pty_socket
              in
              let h = Front_state.create { effects with wake_trigger } in
              Front_state.start ~sw h;
              (h, if native_events then State_routes.event_routes h else [])
            end
          in
          hub := Some h;
          let mail_routes =
            if native_wake then begin
              let w, routes =
                native_mail_wake ~sw ~net ~clock
                  ~mgr:(Eio.Stdenv.process_mgr env)
                  ~install_dir ~mail ~account_home config h
              in
              wake := Some w;
              (* the listing marks a session whose wake nobody followed *)
              Option.iter
                (fun (l : Front_listing_wiring.wired) ->
                  l.provide_unconfirmed (fun () -> Mail_wake.unconfirmed w))
                !sessions;
              routes
            end
            else []
          in
          base @ mail_routes @ if native_wake then Open_routes.routes h else []
        end
        else []
      in
      let mgr = Eio.Stdenv.process_mgr env in
      let g2 =
        match
          G2_routes.real_backends ~net ~clock ~conf_dir:config.conf_dir
            ~static_dir:(Static_policy.root_path static)
            ~pty_socket:config.pty_socket
        with
        | Ok backends -> backends
        | Error message ->
            prerr_endline ("mesh-web: " ^ message);
            exit 2
      in
      (* the configuration owner: the accounts cache, the account helper's
         slots and the protection's background refresh are used by the view
         and account routes, so it runs in every front; its six configuration
         routes and GET /api/config are bound by the test server only *)
      let config_hub =
        match
          Config_routes.hub_of_environment ~conf_dir:config.conf_dir
            ~getenv:Sys.getenv_opt
        with
        | Ok hub -> hub
        | Error message ->
            prerr_endline ("mesh-web: " ^ message);
            exit 2
      in
      let g3 =
        match
          G3_wiring.create ~hub:config_hub
            ~history:
              (if native_config then View_accounts.Write
               else View_accounts.Read_only)
            ~fs ~clock ~mgr ~getenv:Sys.getenv_opt ~install_dir
            ~static_dir:(Static_policy.root_path static)
            ~conf_dir:config.conf_dir
        with
        | Ok g3 -> g3
        | Error message ->
            prerr_endline ("mesh-web: " ^ message);
            exit 2
      in
      Option.iter
        (fun (w : Front_listing_wiring.wired) ->
          w.provide_accounts (fun () ->
              View_accounts.accounts (G3_routes.accounts g3)))
        !sessions;
      Front_config.start ~sw config_hub
        ~protection:
          {
            Front_config.refresh =
              (fun () -> ignore (View_accounts.refresh (G3_routes.accounts g3)));
            sleep = Eio.Time.sleep clock;
          };
      view_accounts := Some (G3_routes.accounts g3);
      let proxy_trust =
        if config.trust_proxy then Mesh_server_auth.Origin.Trust_forwarded_host
        else Mesh_server_auth.Origin.Keep_host_proxies_only
      in
      let pty = Term_session.unix_pty ~net config.pty_socket in
      let home =
        match Sys.getenv_opt "HOME" with
        | Some h -> h
        | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir
      in
      let accounts =
        let installation =
          { Mesh_work_api.getenv = Sys.getenv_opt; home; install_dir }
        in
        G5_accounts_front.create ~hub:config_hub ~mgr ~clock
          ~conf_dir:config.conf_dir ~proxy_trust
          ~helper:(fun () ->
            match Mesh_work_api.helper_command installation "mesh-profile" with
            | Ok found -> found
            | Error `Not_absolute -> None)
          ~list_sessions:(fun () ->
            match
              Host_request.request pty ~clock
                (`Assoc [ ("op", `String "list") ])
            with
            | Host_request.Reply listing -> Some listing
            | Host_request.Refused _ | Host_request.Unreachable -> None
            | Host_request.Refused_not_text ->
                failwith "a PTY host refusal that is not text")
      in
      let fail message =
        prerr_endline ("mesh-web: " ^ message);
        exit 2
      in
      let configuration =
        if not native_config then None
        else
          let cache_dir =
            match Mesh_paths.cache_dir Sys.getenv_opt with
            | Ok d -> d
            | Error message -> fail message
          in
          let facts =
            match
              Config_report.create ~getenv:Sys.getenv_opt ~install_dir
                ~conf_dir:config.conf_dir ~pty_socket:config.pty_socket
                ~cache_dir
                ~port:(Front_env.Port.to_int config.port)
                ~trust_proxy:config.trust_proxy
                ~client_version:(Client_version.create static)
            with
            | Ok facts -> facts
            | Error message -> fail message
          in
          let report =
            {
              Config_routes.facts;
              host =
                (fun () ->
                  Config_host.report ~socket:config.pty_socket ~pty ~clock);
              provisioning =
                (fun () -> G5_accounts_front.provision_capabilities accounts);
            }
          in
          match
            Config_routes.of_environment ~hub:config_hub
              ~accounts:(G3_routes.accounts g3) ~report
              ~conf_dir:config.conf_dir ~getenv:Sys.getenv_opt ~proxy_trust
              ~deny:(fun () -> G3_routes.with_policy g3 View_policy.deny_list)
              ()
          with
          | Ok c -> Some c
          | Error message -> fail message
      in
      let extra =
        match extra_native with
        | None -> []
        | Some build -> build ~sw ~env:(env :> Eio_unix.Stdenv.base) ~config
      in
      let on_listing build =
        match (!hub, !describe, !files, !sessions) with
        | Some hub, Some describe, Some files, Some (w : Front_listing_wiring.wired) ->
            build
              {
                hub;
                describe;
                files;
                sessions = w.sessions;
                sessions_held = w.sessions_held;
                provide_session_requests = w.provide_session_requests;
                provide_history_newest = w.provide_history_newest;
                mail;
                has_forge_watches;
                transfer_forge_watches;
                config_hub;
                view_accounts = G3_routes.accounts g3;
                accounts;
                configuration;
                install_dir;
                idle;
              }
              ~sw ~env:(env :> Eio_unix.Stdenv.base) ~config
        | None, _, _, _ | Some _, None, _, _ | Some _, Some _, None, _ | Some _, Some _, Some _, None ->
            fail "native_on_listing needs native_listing: its routes run on the listing's hub"
      in
      let extra =
        match native_on_listing with None -> extra | Some build -> extra @ on_listing build
      in
      let owned = Option.map on_listing store_owner in
      let extra =
        match owned with None -> extra | Some (o : owned) -> extra @ o.routes
      in
      let history =
        Option.map
          (fun live_where -> (History_web.create (), live_where))
          native_history
      in
      let history_routes =
        match history with
        | None -> []
        | Some (h, live_where) ->
            History_web.start ~sw ~clock h;
            let accounts = History_accounts.of_view (G3_routes.accounts g3) in
            History_web.routes ~accounts ~mgr:(Eio.Stdenv.process_mgr env)
              ~live_where h
            @ (match native_history_resume with
              | None -> []
              | Some build -> build ~sw ~env ~config ~install_dir ~history:h ~accounts)
      in
      (* the sign-in group (Signin_routes): mesh-web's composition and the
         test servers that ask for it; its logout-all revokes the front's
         generation-bound state *)
      let revoke_signed_in = ref ignore in
      let signin =
        if not native_signin then []
        else
          match
            Signin_routes.create ~fs
              ~delay:(fun () -> Eio.Time.sleep clock 1.0)
              ~after_revocation:(fun () -> !revoke_signed_in ())
              ~conf_dir:config.conf_dir ~proxy_trust static
          with
          | Ok s -> Signin_routes.routes s
          | Error message -> fail message
      in
      let push_listing =
        match (push_listing, !sessions) with
        | Some _, _ | None, None -> push_listing
        | None, Some (w : Front_listing_wiring.wired) ->
            (* server.py's push_watcher reads sessions(): one round of the native producer, as
               {"mesh": rows, ...the other fields}; None when it fails *)
            Some
              (fun () ->
                match w.sessions () with
                | (l : Front_state.listing) -> Some (`Assoc (("mesh", `List l.rows) :: l.top))
                | exception (Eio.Cancel.Cancelled _ as e) -> raise e
                | exception _ -> None)
      in
      let push_owner =
        if native_push then Some (push_owner ~net ~clock config) else None
      in
      (* the local session extension (Local_extension_wiring): served only by
         the composition that asks for it, and only with MESH_LOCAL_EXTENSION=1 *)
      let local_extension =
        match (native_local_extension, config.local_extension) with
        | true, Some socket_path -> (
            let project_client_id =
              match Sys.getenv_opt "MESH_RUNNER_LOCAL_CLIENT_ID" with
              | Some id when String.length id >= 4 && String.length id <= 64
                  && String.starts_with ~prefix:"lx-" id
                  && String.for_all (function
                    | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '-' | '_' -> true
                    | _ -> false) id -> Some id
              | _ -> None
            in
            let host_rows () =
              match Host_request.request pty ~clock (`Assoc [ ("op", `String "list") ]) with
              | Host_request.Reply raw -> Listing_rows.valid_host_list raw
              | Host_request.Refused _ | Host_request.Refused_not_text | Host_request.Unreachable -> None
            in
            let document_approval =
              match project_client_id, Sys.getenv_opt "MESH_RUNNER_DOCUMENT_CLIENT_ID",
                    Sys.getenv_opt "MESH_RUNNER_DOCUMENT_APPROVAL" with
              | Some id, Some approved, Some digest when String.equal id approved -> Some digest
              | _ -> None
            in
            let upload =
              match document_approval, Sys.getenv_opt "MESH_RUNNER_UPLOAD_APPROVAL",
                    Mesh_paths.cache_dir Sys.getenv_opt with
              | Some digest, Some approved, Ok cache_dir when String.equal digest approved ->
                  Some (fun approval name size ->
                      if not (String.equal digest approval) || size > Files_routes.upload_max then None
                      else
                        let file = Eio.Cancel.protect (fun () ->
                            Eio_unix.run_in_systhread ~label:"runner upload begin" (fun () ->
                                Upload_store.begin_upload (Upload_store.dir ~cache_dir)
                                  ~day:(Files_routes.local_day (Unix.gettimeofday ()))
                                  (Upload_store.sanitize name) ~size)) in
                        Some Lx_server.{
                          (* The connection reader processes parts in order. Finish each
                             disk operation before cancellation can clean up the handle. *)
                          append = (fun bytes -> Eio.Cancel.protect (fun () ->
                              Eio_unix.run_in_systhread ~label:"runner upload append"
                                (fun () -> Upload_store.append file bytes)));
                          commit = (fun ~publish -> Eio.Cancel.protect (fun () ->
                              Eio_unix.run_in_systhread ~label:"runner upload commit"
                                (fun () -> Upload_store.commit_guarded file ~publish ~now:(Unix.gettimeofday ()) ~log:prerr_endline)));
                          abort = (fun () -> Eio.Cancel.protect (fun () ->
                              Eio_unix.run_in_systhread ~label:"runner upload abort"
                                (fun () -> Upload_store.abort file)));
                        })
              | _, _, (Ok _ | Error _) -> None
            in
            match
              Local_extension_wiring.start ~sw ~net
                ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t)
                config ~socket_path
                ~project_client_id ~upload
                ~describe_document:(Option.map (fun digest (session : Lx_protocol.session) approval target bases ->
                    if not (String.equal digest approval) then Error `Out_of_scope
                    else if bases <> [] || not (Filename.is_relative target) then
                      G3_routes.describe_document g3 target bases
                    else
                      let open Yojson.Safe.Util in
                      let cwd row =
                        if member "name" row = `String session.name &&
                           Listing_rows.num_equal (member "created" row) (`Float session.created)
                        then to_string_option (member "cwd" row) else None
                      in
                      match Option.bind (host_rows ()) (List.find_map cwd) with
                      | Some path when not (Filename.is_relative path) ->
                          G3_routes.describe_document g3 target [path]
                      | Some _ | None -> Error `Unavailable) document_approval)
                ~document:(Option.map (fun digest _session (doc : Lx_protocol.document_read) ->
                    if String.equal digest doc.approval then G3_routes.read_document g3 doc
                    else Error `Out_of_scope) document_approval)
                ~project:(fun (session : Lx_protocol.session) ->
                  (* A scoped reader needs one native incarnation, not a full
                     application listing (which also discovers external agents,
                     histories and projects). Keep the host result authoritative
                     and let the pure projector enforce exact name/incarnation. *)
                  let open Yojson.Safe.Util in
                  match host_rows () with
                  | None -> Error `Unavailable
                  | Some raw ->
                      let rows = List.map (fun item ->
                        let name = member "name" item in
                        let created = member "created" item in
                        `Assoc [ ("kind", `String "mesh"); ("id", name);
                          ("name", name); ("created", created) ]) raw in
                      Mesh_session_state.Sessions_state.scoped_row_of_listing
                        ~listed:true ~rows ~interactive:false
                        ~name:session.name ~created:session.created)
            with
            | Ok server ->
                Printf.printf "mesh-web: local extension on %s\n%!" socket_path;
                Some server
            | Error message ->
                prerr_endline ("mesh-web: local extension not started: " ^ message);
                None)
        | true, None | false, _ -> None
      in
      let dictation = ref None in
      let forge_watch, session_info_providers =
        match
          Forge_watch_runtime.enable ~sw ~net ~clock ~conf_dir:config.conf_dir
            ~identity:
              {
                G4_routes.host = (fun body -> Host_request.request pty ~clock body);
                mail;
                blocking = (fun f -> Eio_unix.run_in_systhread ~label:"forge-watch" f);
              }
            ~wake:!wake ~offers:watch_offers ~getenv:Sys.getenv_opt
            ?can_notify:(Option.map (fun owner () ->
              Push_owner.available owner && Push_owner.subs owner <> []) push_owner)
            ?notify:(Option.map (fun owner -> Push_owner.notify_pending owner) push_owner)
            ~provide:(fun ~requests ~settings ->
              Option.iter
                (fun (w : Front_listing_wiring.wired) ->
                  w.provide_forge_watch ~requests ~settings)
                !sessions)
            ()
        with
        | None -> ([], session_info_providers)
        | Some backend ->
            forge_store := Some backend.store;
            ( Forge_watch_route.routes backend,
              Forge_watch_runtime.session_info backend :: session_info_providers )
      in
      let native =
        let module Info = Mesh_connector_host.Session_info in
        let providers = List.fold_left Info.register Info.empty session_info_providers in
        let info = Session_info_route.route
            ~host:(fun body -> Host_request.request pty ~clock body) providers in
        [ info ] @ signin @ state @ extra @ history_routes
        @ (if native_local_extension then
             Local_extension_routes.routes ~proxy_trust (fun () -> local_extension)
           else [])
        @ Session_artifact_routes.routes ~sw ~clock ~mgr ~conf_dir:config.conf_dir ~install_dir
            ~changes:artifact_changes
            ~host:(fun body -> Host_request.request pty ~clock body)
        @ forge_watch
        @ (if native_push then Option.fold ~none:[] ~some:(fun owner ->
              push_routes ~sw ~net ~clock ?push_listing ~owner config) push_owner
           else [])
        @ G1_routes.routes
            (G1_routes.real_backends ~net ~clock ~mgr ~getenv:Sys.getenv_opt
               ~install_dir ~pty_socket:config.pty_socket)
        @ G2_routes.routes g2
        @ (match !hub with
           | Some h when native_listing ->
               (* the hub's open queue is what the listing serves: the agent's
                  open routes (bound above under native_wake) and the writes
                  that queue to it *)
               (if native_wake then [] else Open_routes.routes h)
               @ Open_routes.writes h ~g2 ~g3
           | Some _ | None -> [])
        @ G6_routes.routes (G6_routes.real_backends ~getenv:Sys.getenv_opt)
        @ G3_routes.routes g3
        @ Files_routes.routes
            (match Mesh_paths.cache_dir Sys.getenv_opt with
            | Ok cache_dir ->
                Files_routes.create ~sw ~mgr ~getenv:Sys.getenv_opt ~cache_dir
                  ~now:Unix.gettimeofday ~log:prerr_endline
            | Error message ->
                prerr_endline message;
                exit 2)
        @ G5_accounts_front.routes accounts
        @ native_g4_g7a ~net ~clock ~mgr ~install_dir ~mail config
        @ G8_routes.routes ~fs static
        @ (match configuration with Some c -> Config_routes.routes c | None -> [])
        @ (if native_dictation then
             Dictation_routes.routes ~proxy_trust ~current:(fun () -> !dictation)
           else [])
      in
      let auth =
        match Front_auth.create ~net ~clock ~static ~native config with
        | Ok auth -> auth
        | Error message ->
            prerr_endline ("mesh-web: " ^ message);
            exit 2
      in
      if native_dictation then
        dictation :=
          Some
            (auth,
             Dictation_worker.start ~sw ~mgr ~net ~clock ~install_dir
               ~inventory:config.pty_socket ~getenv:Sys.getenv_opt
               ~environ:(Unix.environment ())
               ~generation:(fun () -> Front_auth.current_generation auth)
               ~random_bytes:Front_state_effects.random_bytes);
      let terminals =
        Front_terminal.create ~clock
          ~pty:(Term_session.unix_pty ~net config.pty_socket)
          (* a clean lease release: the wake owner's trigger, when it is here *)
          ~wake:(fun () -> Option.iter Mail_wake.trigger !wake)
          auth
      in
      control := Option.map (fun (w : Front_listing_wiring.wired) ->
          Control_events.start ~sw ~clock
            (w.control_fields
            @ [ "artifactChanges",
                (fun () -> Some (Artifact_changes.to_json artifact_changes));
                "artifactsUnrecorded",
                fun () -> Some (Artifact_changes.unrecorded_to_json artifact_changes) ]))
          !sessions;
      let after_logout_all () =
        Front_terminal.revoke_all terminals Term_session.Logout;
        (* an owner decision: a logout of every device forgets the paired
           local clients too, even when the sign-in cannot be read now *)
        Option.iter Lx_server.logout_all local_extension;
        Option.iter Config_routes.clear_elevations configuration;
        Option.iter
          (fun (_, worker) -> Dictation_worker.confirm_current worker)
          !dictation
      in
      revoke_signed_in := after_logout_all;
      Eio.Fiber.fork_daemon ~sw (fun () ->
          Front_terminal.watch_generation terminals);
      (* server.py's start_vibe_hooks_sweeper: the Vibe hooks directories no session of the PTY host claims *)
      if native_vibe_sweeper then
        Eio.Fiber.fork_daemon ~sw (fun () ->
            let pty = Term_session.unix_pty ~net config.pty_socket in
            let purge_log = Vibe_sweeper.once print_endline in
            Vibe_sweeper.run
              {
                Vibe_sweeper.list =
                  (fun () ->
                    match
                      Host_request.request pty ~clock
                        (`Assoc [ ("op", `String "list") ])
                    with
                    | Host_request.Reply listing -> Some listing
                    | Host_request.Refused _ | Host_request.Refused_not_text
                    | Host_request.Unreachable ->
                        None);
                purge =
                  (fun ~keep ->
                    Eio_unix.run_in_systhread ~label:"vibe-hooks-sweep"
                      (fun () ->
                        Vibe_sweeper.purge ~log:purge_log
                          ~conf_dir:config.conf_dir ~keep
                          ~grace:Vibe_sweeper.grace ~now:(Wall_clock.now ()) ()));
                sleep = Eio.Time.sleep clock;
                log = print_endline;
              });
      let forward ?on_status connection request body pass =
        Reverse_proxy.forward ?on_status ~net ~clock ~backend:config.backend
          ~pass connection request body
      in
      let handler connection ((sw, peer), _) request body =
        match
          Front_auth.admit auth ~peer:(Front_peer.of_sockaddr peer) request
        with
        | Error refusal -> Front_auth.refusal refusal
        | Ok pass -> (
            Option.iter
              (fun owner -> Front_auth.promote owner connection)
              (Front_auth.owner pass);
            match Front_auth.action pass with
            | Front_auth.Forward -> forward connection request body pass
            | Front_auth.Forward_then_revoke_sockets ->
                (* api_logout_all closes server.py's sockets; these are ours *)
                forward connection request body pass ~on_status:(fun status ->
                    if status >= 200 && status < 300 then after_logout_all ())
            | Front_auth.Control owner ->
                (match !control with
                 | None -> Ws_http.respond ~status:`Not_found ""
                 | Some t -> Front_terminal.handle_control terminals (Control_events.serve t) connection request owner)
            | Front_auth.Terminal owner ->
                Front_terminal.handle terminals ~sw connection request owner
            | Front_auth.Static path ->
                Static_files.serve ~fs ~root:static request ~path
            | Front_auth.Native handler ->
                let response = Route_handler.run handler { connection; request; body } in
                Option.iter (fun t -> Control_events.after_write t request response) !control;
                response)
      in
      (* Before admission nobody is known: an unauthenticated peer must not
         hold the connections. Each connection may hold three descriptors
         (client, backend or PTY host, a file), so the cap follows the
         descriptor limit, raised to its hard bound; the head is due within
         10 s and an idle keep-alive connection ends after 15 s (aiohttp: no
         head bound, 75 s). Shared by every listening address. A quarter of
         the places is reserved to connections that proved the owner
         (Front_auth.promote): the oldest unproven connection is dropped to
         make room, so a flood of connections that prove nothing does not
         keep the owner out. A remote address holds at most 32 unproven
         connections; loopback is not capped (tailscale serve). *)
      let nofile = File_stat.raise_nofile () in
      let max_connections =
        max 64 ((nofile - 64) / (3 * List.length sockets))
      in
      let limits =
        {
          Ws_http.default_limits with
          max_connections;
          head_timeout = 10.;
          keep_alive_timeout = 15.;
          reserved = max_connections / 4;
          max_unproven_per_peer = 32;
        }
      in
      (* SIGTERM or SIGINT: close every terminal socket with 1012, as
         close_sockets does, then stop. The request is kept (a broadcast nobody
         awaits yet is lost): a signal during the start below still stops the
         server. A further signal while it stops changes nothing, so the stop
         is not cut short: the dictation worker is still stopped (killed if it
         does not exit within its bound) and reaped, and its private socket
         directory removed. Under the default disposition, a SIGINT during the
         stop ended the process with the worker left running. *)
      let stopping = Eio.Condition.create () in
      let stop_requested = Atomic.make false in
      let request_stop =
        Sys.Signal_handle
          (fun _ ->
            Atomic.set stop_requested true;
            Eio.Condition.broadcast stopping)
      in
      Sys.set_signal Sys.sigterm request_stop;
      Sys.set_signal Sys.sigint request_stop;
      (() [@mesh.profile.install]);
      (* the last step before serving: every approved request scheduled. A
         failure of any step above exited before it, leaving them approved. *)
      Option.iter (fun (o : owned) -> o.start ()) owned;
      Eio.Fiber.first
        (fun () ->
          Eio.Condition.loop_no_mutex stopping (fun () ->
              if Atomic.get stop_requested then Some () else None);
          Front_terminal.revoke_all terminals Term_session.Restart;
          (* the local extension's last frames (at most 3 s) are written
             while the rest stops: the whole stays within the 10 s bound
             below, plus the 0.5 s for the close frames *)
          Eio.Fiber.both (fun () -> Option.iter Lx_server.stop local_extension) @@ fun () ->
          Option.iter Mail_wake.shutdown !wake;
          Option.iter Front_state.shutdown !hub;
          Front_config.shutdown config_hub;
          Option.iter (fun (h, _) -> History_web.shutdown h) history;
          Option.iter (fun (_, worker) -> Dictation_worker.shutdown worker) !dictation;
          (* the session-action tasks cancelled and awaited (server.py's
             stop_session_actions), within a bound: a task still in a store
             statement after it ends with the process, as a crash would (its
             row reported execution_unknown at the next start) *)
          Option.iter
            (fun (o : owned) ->
              match bounded_stop ~clock ~limit:10. o.stop with
              | `Stopped -> ()
              | `Timed_out ->
                  prerr_endline "mesh-web: session actions still running 10 s after SIGTERM; exiting";
                  exit 1)
            owned;
          (* the close frames, then the end *)
          Eio.Time.sleep clock 0.5)
        (fun () ->
          Eio.Fiber.List.iter
            (fun socket ->
              Ws_http.run ~clock ~limits ~body_mode:Reverse_proxy.body_mode
                ~peer_key:Front_peer.cap_key
                ~on_error:(fun exn ->
                  prerr_endline ("mesh-web: " ^ Printexc.to_string exn))
                socket handler)
            sockets)
