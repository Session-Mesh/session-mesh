(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Portfolio = Mesh_project_reads.Portfolio

(* os.path.lexists: a dangling link counts *)
let lexists path =
  match Unix.lstat path with _ -> true | exception Unix.Unix_error _ -> false

type wired = {
  hub : Front_state.t;
  control_fields : unit -> (string * Yojson.Safe.t) list;
  routes : Route_handler.native list;
  describe : prune:bool -> Yojson.Safe.t list -> Yojson.Safe.t list;
  files : Listing_files.t;
  sessions : unit -> Front_state.listing;
  sessions_held : unit -> Front_state.listing;
  provide_session_requests : (unit -> Yojson.Safe.t option) -> unit;
  provide_history_newest : Listing_routes.newest_for -> unit;
  provide_unconfirmed : (unit -> (string * float) list) -> unit;
  provide_accounts : (unit -> Front_config.accounts) -> unit;
  provide_release_pruning : (unit -> unit) -> unit;
  provide_forge_watch :
    requests:(unit -> (Yojson.Safe.t, unit) result) option -> settings:Yojson.Safe.t -> unit;
}

(* account_label(account, backend): the label the alias declares for the backend (opencode is opencode-v2), else its
   own label, else (an alias removed from the file since) the id *)
let account_label (accounts : Front_config.accounts) ~account ~backend =
  let backend =
    match backend with
    | `String "opencode" -> Some G5_ids.Backend.Opencode_v2
    | `String b -> G5_ids.Backend.of_string b
    | _ -> None
  in
  match
    List.find_opt
      (fun (a : G5_aliases.Alias.t) -> (a.id :> string) = account)
      accounts.declared
  with
  | None -> account
  | Some a -> (
      match (a.backend_labels, backend) with
      | Some labels, Some b -> (
          match List.assoc_opt b labels with Some l -> l | None -> a.label)
      | _ -> a.label)

let start ~idle ~wake_trigger ~mail ~sw ~env ~(config : Front_env.t) ~static_dir ~install_dir
    ~getenv =
  let net = Eio.Stdenv.net env and clock = Eio.Stdenv.clock env in
  let real =
    Front_state_effects.real ~net ~clock ~pty_socket:config.pty_socket
  in
  let host =
    Listing_host.create ~socket:config.pty_socket
      ~list:(fun () ->
        real.Front_state.host (`Assoc [ ("op", `String "list") ]))
      ~wall:real.wall ~mono:real.mono
  in
  let conf_dir = config.conf_dir in
  let files =
    Listing_files.create ~conf_dir ~wall:real.wall ~mono:real.mono ~log:real.log
  in
  let effects =
    {
      real with
      Front_state.wake_trigger =
        wake_trigger;
      Front_state.read_host = (fun () -> Listing_host.read host);
      claim_conversation =
        (fun claim ->
          try
            Eio_unix.run_in_systhread (fun () ->
                Listing_files.claim files claim)
          with (Unix.Unix_error _ | Sys_error _ | Failure _) as e ->
            real.log
              ("event: conversation of " ^ claim.Front_state.name
             ^ " not recorded: " ^ Printexc.to_string e));
    }
  in
  let hub = Front_state.create effects in
  let home =
    match getenv "HOME" with
    | Some h when h <> "" -> h
    | Some _ | None -> (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir
  in
  let native_profile_mode () =
    lexists (Filename.concat conf_dir "backend-profiles.json")
    || lexists (Filename.concat conf_dir "backend-profiles.migrated")
  in
  (* one store: the round mints the selectors, the diff route resolves them *)
  let portfolio =
    Portfolio.Store.create
      ~key:(Front_state.diff_selector_key hub)
      ~random:real.random_bytes
  in
  (* the pending session requests: empty until the request store's owner
     provides them (only a server that binds the session actions does) *)
  let session_requests =
    ref (Listing_producer.empty_providers ~native_profile_mode).session_requests
  in
  (* history.newest_for: none until the owner of the History index provides it *)
  let history_newest =
    ref (Listing_producer.empty_providers ~native_profile_mode).history_newest
  in
  (* claude_wakes.unconfirmed() | codex_wakes.unconfirmed(): none until the
     owner of the wakes provides them (only a server that binds them does) *)
  let unconfirmed = ref (fun () -> []) in
  (* the declared aliases (_ACCOUNTS): none until the configuration owner provides its cache, so the label is the id *)
  let accounts_cache = ref (fun () -> Front_config.accounts_unread) in
  (* the rows are built in a system thread, where the owner cannot be called: a round reads the cache first, in its fiber *)
  let accounts_now = Atomic.make Front_config.accounts_unread in
  let read_accounts () =
    match !accounts_cache () with
    | accounts -> Atomic.set accounts_now accounts
    | exception (Eio.Cancel.Cancelled _ as c) -> raise c
    | exception _ -> ()
  in
  (* agentmail.release_pruning: nothing to release until the mailbox's owner provides it *)
  let release_pruning = ref ignore in
  (* No pending requests until forge watch starts and provides a reader. *)
  let forge_watch_requests = ref None in
  (* _read_extras: an extra read from its store in a system thread; a failure
     is logged and keeps the last value *)
  let read_extra ~label ~field read =
    match Eio_unix.run_in_systhread ~label read with
    | Ok value -> Some value
    | Error unreadable ->
        print_endline ("sessions: " ^ field ^ ": " ^ unreadable);
        flush stdout;
        None
    | exception (Eio.Cancel.Cancelled _ as c) -> raise c
    | exception e ->
        print_endline ("sessions: " ^ field ^ ": " ^ Printexc.to_string e);
        flush stdout;
        None
  in
  let listing =
      {
        Listing_producer.hub;
        host;
        files;
        describe =
          Listing_describe.create ~home
            ~claude_root:(fun id ->
              match List.filter (fun (a : G5_aliases.Alias.t) -> (a.id :> string) = id)
                      (Atomic.get accounts_now).declared with
              | [ a ] -> Option.map (fun path -> (path : G5_ids.Folder.t :> string)) a.claude_config_dir
              | _ -> None)
            ~cache_dir:(Result.to_option (Mesh_paths.cache_dir getenv))
            ~getenv ~self_pid:(Unix.getpid ());
        observability = Listing_observability.create_real ~mono:real.mono;
        portfolio;
        observer =
          Portfolio.process_observer ~mgr:(Eio.Stdenv.process_mgr env) ~clock;
        root = install_dir;
        home;
        agy_quiet =
          Mesh_session_state.Reported_state.agy_quiet_seconds
            (getenv "MESH_AGY_QUIET_SECONDS");
        blocking =
          { Listing_producer.run = (fun f -> Eio_unix.run_in_systhread f) };
        providers =
          {
            Listing_producer.accounts =
              {
                Listing_rows.label =
                  (fun ~account ~backend ->
                    account_label (Atomic.get accounts_now) ~account ~backend);
                native_profile_mode;
              };
            session_requests = (fun () -> !session_requests ());
            (* _read_extras agentMailConsent: the pending approval requests the page asks the owner about, read from the
               mailbox *)
            agent_mail_consent =
              (fun () ->
                read_extra ~label:"agent-mail-consent" ~field:"agentMailConsent" (fun () ->
                    match Mesh_agent_mail.Owner.consent_projection mail with
                    | Ok p ->
                        Ok (`List (List.map Mesh_agent_mail.Json.consent_request p.requests))
                    | Error _ -> Error "mailbox unreadable"));
            (* forgeWatchRequests: read from the forge watch store, as agentMailConsent; no read while forge watch is
               off *)
            forge_watch_requests =
              (fun () ->
                match !forge_watch_requests with
                | None -> Some (`List [])
                | Some requests ->
                    read_extra ~label:"forge-watch-requests" ~field:"forgeWatchRequests" (fun () ->
                        Result.map_error (fun () -> "store unreadable") (requests ())));
            (* The setting is published before any listing request and refreshed by owner policy changes. *)
            forge_watch = (fun () -> None);
            release_pruning = (fun () -> !release_pruning ());
            history_newest =
              (fun ~kind ~cwd ~since ~exclude ->
                !history_newest ~kind ~cwd ~since ~exclude);
            (* the open queue the hub owns: the commands and documents the
               agent routes and /api/open queue *)
            opens =
              (fun live ->
                let number = function
                  | `Int n -> float_of_int n
                  | `Float f -> f
                  | _ -> nan
                in
                `List
                  (Front_state.call hub
                     (Front_state.Open_snapshot
                        (Option.map
                           (List.map (fun (name, created) ->
                                (name, number created)))
                           live))));
            unconfirmed = (fun () -> !unconfirmed ());
            moved = (fun () -> Listing_idle.moved idle);
            pending = Listing_idle.pending idle;
          };
      }
  in
  let producer, held_round = Listing_producer.make_with_held listing in
  let producer =
    let module P = (val producer) in
    (module struct
      include P

      let round read =
        read_accounts ();
        P.round read
    end : Front_state.PRODUCER)
  in
  let held_round read =
    read_accounts ();
    held_round read
  in
  Front_state.start ~sw ~producer hub;
  let version = Listing_client_version.create ~static:static_dir in
  let routes =
    State_routes.routes hub
      ~client_version:(fun () -> Listing_client_version.get version)
      ~sessions_wait:
        (State_routes.sessions_wait_setting (getenv "MESH_SESSIONS_WAIT"))
      ~wait_complete:(getenv "MESH_TEST_SESSIONS_COMPLETE" = Some "1")
    @ Portfolio_diff_route.routes hub portfolio
        ~mgr:(Eio.Stdenv.process_mgr env) ~clock ~install_dir
  in
  (* sessions(organisation_lock=...): a round of the producer the hub runs (its _RECORDED), on a fresh read
     of the host; the round takes the organisation lock itself *)
  let sessions () =
    let module P = (val producer) in
    P.round (Listing_host.read host)
  in
  (* sessions() without organisation_lock, by a caller that holds it (live_where): the read made under the lock *)
  let sessions_held () = held_round (Listing_host.read host) in
  {
    hub;
    routes;
    control_fields = (fun () ->
      let p = listing.providers in
      ("opens", `List (Front_state.call hub Front_state.Control_opens)) ::
      List.filter_map (fun (name, read) -> Option.map (fun v -> name, v) (read ()))
        [ "sessionRequests", p.session_requests; "agentMailConsent", p.agent_mail_consent;
          "forgeWatchRequests", p.forge_watch_requests ]);
    describe = Listing_producer.describe_with_hooks listing;
    files;
    sessions;
    sessions_held;
    provide_session_requests = (fun read -> session_requests := read);
    provide_history_newest = (fun newest -> history_newest := newest);
    provide_unconfirmed = (fun read -> unconfirmed := read);
    provide_accounts = (fun read -> accounts_cache := read);
    provide_release_pruning = (fun release -> release_pruning := release);
    provide_forge_watch =
      (fun ~requests ~settings ->
        forge_watch_requests := requests;
        Front_state.call hub
          (Set_extras
             {
               update = None;
               session_requests = None;
               agent_mail_consent = None;
               forge_watch_requests = None;
               forge_watch = Some settings;
             }));
  }
