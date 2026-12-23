(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Rows = Listing_rows
module Reported = Mesh_session_state.Reported_state
module Signal_bus = Mesh_server_state.Signal_bus

type json = Yojson.Safe.t

type providers = {
  accounts : Listing_rows.accounts;
  opens : (string * json) list option -> json;
  moved : unit -> (string * json) list;
  pending : int -> bool;
  unconfirmed : unit -> (string * float) list;
  session_requests : unit -> json option;
  agent_mail_consent : unit -> json option;
  forge_watch_requests : unit -> json option;
  forge_watch : unit -> json option;
  release_pruning : unit -> unit;
  history_newest : Listing_routes.newest_for;
}

let empty_providers ~native_profile_mode =
  {
    accounts = Rows.no_accounts ~native_profile_mode;
    opens = (fun _ -> `List []);
    moved = (fun () -> []);
    pending = (fun _ -> false);
    unconfirmed = (fun () -> []);
    session_requests = (fun () -> Some (`List []));
    agent_mail_consent = (fun () -> Some (`List []));
    forge_watch_requests = (fun () -> Some (`List []));
    forge_watch = (fun () -> Some Front_state.forge_watch_off);
    release_pruning = ignore;
    history_newest = (fun ~kind:_ ~cwd:_ ~since:_ ~exclude:_ -> None);
  }

type blocking = { run : 'a. (unit -> 'a) -> 'a }

type config = {
  hub : Front_state.t;
  host : Listing_host.t;
  files : Listing_files.t;
  describe : Listing_describe.t;
  observability : Listing_observability.t;
  portfolio : Mesh_project_reads.Portfolio.Store.t;
  observer : Mesh_project_reads.Portfolio.observer;
  root : string;
  home : string;
  agy_quiet : float;
  blocking : blocking;
  providers : providers;
}

let member = Rows.member
let name_of raw = match member "name" raw with `String s -> s | _ -> ""

(* {name: created} of a host list, for organize.view *)
let live_of raw : Organize_core.live =
  List.map (fun s -> (name_of s, member "created" s)) raw

let set key value = function
  | `Assoc fields ->
      if List.mem_assoc key fields then
        `Assoc
          (List.map
             (fun (k, v) -> if k = key then (k, value) else (k, v))
             fields)
      else `Assoc (fields @ [ (key, value) ])
  | other -> other

let update fields row =
  List.fold_left (fun row (k, v) -> set k v row) row fields

let organisation config ~prune ?read_at raw =
  match
    Listing_files.organisation config.files ~prune ?read_at (live_of raw)
  with
  | Ok view -> view
  | Error message -> failwith ("organisation: " ^ message)

(* ---------------------------------------------------------- membership *)

let membership config raw =
  let org, known =
    config.blocking.run (fun () ->
        ( organisation config ~prune:false raw,
          Listing_files.provisional config.files ))
  in
  let opens =
    config.providers.opens
      (Some
         (List.filter_map
            (fun s ->
              match (member "name" s, member "created" s) with
              | `String n, ((`Int _ | `Float _) as c) -> Some (n, c)
              | _ -> None)
            raw))
  in
  let accounts = config.providers.accounts in
  let build fresh =
    let rows =
      List.map
        (Rows.member_row ~known_client:(Listing_describe.known_client config.describe)
          ~known_notice:(Listing_describe.known_notice config.describe)
          ~known ~org:org.Organize_core.view_sessions accounts)
        fresh
    in
    let top =
      [
        ("external", `List []);
        ("client_capabilities", Listing_describe.client_capabilities config.describe);
        ("folders", `List (List.map (fun f -> `String f) org.view_folders));
        ("home", `String config.home);
        ("restorable", `List []);
        ("management", `Assoc [ ("state", `String "pending") ]);
        ("ptyhost", `Bool true);
        ("opens", opens);
      ]
    in
    (rows, top)
  in
  { Front_state.build }

(* ------------------------------------------------------- _list_sessions *)

(* _bind_profile_discovery *)
let bind_profile_discovery config described raw =
  let meta = Rows.meta raw in
  let digest =
    match List.assoc_opt "account_context_revision" meta with
    | Some (`String s) ->
        String.length s = 64
        && String.for_all
             (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
             s
    | Some _ | None -> false
  in
  let has_account =
    Rows.truthy (Option.value ~default:`Null (List.assoc_opt "account" meta))
  in
  match member "agent" described with
  | `Assoc fields
    when has_account
         && (digest || config.providers.accounts.native_profile_mode ())
         &&
         match List.assoc_opt "type" fields with
         | Some (`String ("pi" | "opencode")) -> true
         | Some _ | None -> false ->
      set "agent"
        (`Assoc
           (List.filter
              (fun (k, _) ->
                List.mem k [ "type"; "pid"; "argv"; "started"; "foreground" ])
              fields))
        described
  | _ -> described

let numeric = function `Int i -> float_of_int i | `Float f -> f | _ -> 0.

let mesh_row config d (s : json) org =
  let d = bind_profile_discovery config d s in
  let accounts = config.providers.accounts in
  let known_agent = Rows.member "known_agent" (`Assoc (Rows.meta s)) in
  let switch_qualified = Rows.native_switch_available accounts known_agent s in
  let d =
    match member "agent" d with
    | `Assoc fields as observed
      when switch_qualified
           && member "type" observed = known_agent
           && member "foreground" observed = `Bool true -> (
        match List.assoc_opt "pid" fields with
        | Some (`Int pid) ->
            let started = Listing_describe.proc_start pid in
            if started > 0. then
              set "agent" (set "started" (`Float started) observed) d
            else d
        | Some _ | None -> d)
    | _ -> d
  in
  let notice = Rows.session_notice ~known_notice:(Listing_describe.known_notice config.describe) s in
  let agent = member "agent" d in
  let restart =
    match (known_agent, member "pid" agent) with
    | (`String ("claude" | "codex") as kind), (`Int pid as process)
      when pid > 0 && member "type" agent = kind && member "foreground" agent = `Bool true
           && process <> member "pid" s && notice = `Null
           && Rows.supports s "agent_relaunch_v1" && Rows.supports s "agent_relaunch_bound_v1" ->
        [ ("restart_capable", `Bool true) ]
    | _ -> []
  in
  let d =
    update
      ([
         ("id", member "name" s);
         ("name", member "name" s);
         ("kind", `String "mesh");
         ("created", member "created" s);
         ("attached", member "attached" s);
         ("activity", member "activity" s);
         ("pty_capabilities", Rows.terminal_input_capabilities s);
         ("switch_qualified", `Bool switch_qualified);
         ( "known_agent",
           match known_agent with
           | `String k when Listing_describe.known_client config.describe k -> known_agent
           | _ -> `Null );
         ("notice", notice);
       ]
      @ Rows.account_fields accounts s
      @ restart
      @ Rows.org_fields org (name_of s))
      d
  in
  if notice <> `Null then set "agent" `Null d else d

type listed_data = {
  mesh : json list;
  external_ : json list;
  folders : json;
  now : float;
}

let list_sessions config raw =
  let d = config.describe in
  let round = Listing_describe.round d ~sessions:(List.length raw) in
  Listing_describe.note_host_parents d round raw;
  let org = organisation config ~prune:false raw in
  let mesh =
    List.map
      (fun s ->
        let pid = match member "pid" s with `Int p -> p | _ -> 0 in
        let account = member "account" (`Assoc (Rows.meta s)) in
        let described = Listing_describe.describe d round ~account ~pid in
        mesh_row config described s org.view_sessions)
      raw
    |> Rows.mesh_order
  in
  let term =
    Listing_describe.external_sessions d round
    |> List.stable_sort (fun a b ->
        let updated row =
          match member "updated" (member "agent" row) with
          | (`Int _ | `Float _) as u -> -.numeric u
          | _ -> -0.
        in
        Float.compare (updated a) (updated b))
  in
  let all = Mesh_discover.Agents.drop_duplicate_guessed_ids (mesh @ term) in
  Listing_describe.finish d;
  let mesh = List.filteri (fun i _ -> i < List.length mesh) all in
  let term = List.filteri (fun i _ -> i >= List.length mesh) all in
  let term =
    List.map
      (fun t ->
        let pending =
          match member "pid" t with
          | `Int p -> config.providers.pending p
          | _ -> false
        in
        set "pending" (`Bool pending) t)
      term
  in
  {
    mesh;
    external_ = term;
    folders = `List (List.map (fun f -> `String f) org.view_folders);
    now = Unix.gettimeofday ();
  }

(* ------------------------------------------------------- _record_listing *)

let same_incarnation (n, c) (n', c') =
  Rows.num_equal n n' && Rows.num_equal c c'

(* [_record_listing(data, None, order)]: the reads of the host and the
   organisation again, under the organisation lock, then the snapshot *)
let record_listing config ~recorded mesh ~order ~read_at
    (r : Front_state.host_read) =
  if not r.listed then (mesh, None, [], false)
  else begin
    let raw = r.raw in
    let seen = List.map (fun s -> (member "name" s, member "created" s)) raw in
    let org = organisation config ~prune:true ~read_at raw in
    let mesh =
      List.filter
        (fun d ->
          List.exists
            (same_incarnation (member "name" d, member "created" d))
            seen)
        mesh
      |> List.map (fun d ->
          update (Rows.org_fields org.view_sessions (name_of d)) d)
      |> Rows.mesh_order
    in
    let folders = `List (List.map (fun f -> `String f) org.view_folders) in
    if order < !recorded then
      (mesh, Some folders, Listing_files.restorable config.files, false)
    else begin
      recorded := order;
      let nonces =
        List.filter_map
          (fun s ->
            match List.assoc_opt "nonce" (Rows.meta s) with
            | Some (`String n) -> Some ((member "name" s, member "created" s), n)
            | Some _ | None -> None)
          raw
      in
      let snapshot_rows =
        List.map
          (fun row ->
            match List.find_opt (fun s -> same_incarnation (member "name" s, member "created" s)
                                      (member "name" row, member "created" row)) raw with
            | Some s -> (
                let row = match member "first_interaction_nonce" s, member "first_interaction_sid" s with
                  | (`String reference as nonce), (`String _ as sid) ->
                      let row = set "first_interaction_nonce" nonce row in
                      let agent = member "agent" row in
                      (* A transcript observed in the exact account is positive
                         evidence even if it is later removed. The reference
                         in an older snapshot cannot restore empty evidence. *)
                      (if member "type" agent = `String "claude"
                          && member "session_id" agent = sid then
                         let confirmed = Rows.truthy (member "last" agent)
                             || Rows.truthy (member "said" agent) in
                         if confirmed || member "updated" agent <> `Null then
                           Option.iter (fun directory ->
                             ignore (Mesh_first_interaction.revoke ~confirmed ~directory
                               ~name:(name_of row) ~created:(numeric (member "created" row))
                               ~nonce:reference ())) (Mesh_first_interaction.directory ()));
                      (match agent with
                      | `Assoc _ when member "type" agent = `String "claude"
                          && member "session_id" agent = `Null -> set "agent" (set "session_id" sid agent) row
                      | _ -> row)
                  | _ -> row in
                match List.assoc_opt "startup_arguments_digest" (Rows.meta s) with
                | Some (`String _ as digest) -> set "startup_arguments_digest" digest row
                | Some _ | None -> row)
            | None -> row)
          mesh
      in
      let restorable, durable =
        Listing_files.record config.files ~mesh:snapshot_rows ~host:r.identity ~seen ~nonces
          ~order
      in
      (mesh, Some folders, restorable, durable)
    end
  end

(* ------------------------------------------------------------ _listing *)

let signals_json references =
  `List (List.map Signal_bus.reference_to_yojson references)

(* [organisation_held]: the caller holds app["organisation_lock"] ([sessions()] with no lock, as [live_where]
   calls it under the lock): the records are made on [read] itself, never on a second read, and the lock is not
   taken again (it is not reentrant) *)
let round ?(organisation_held = false) config ~recorded (read : Front_state.host_read) =
  let hub = config.hub in
  let raw = read.raw and listed = read.listed and order = read.order in
  let observed_at =
    match Listing_host.listed_at config.host ~order with
    | Some at -> at
    | None -> Unix.gettimeofday ()
  in
  let data = config.blocking.run (fun () -> list_sessions config raw) in
  let mesh =
    if listed then
      Front_state.call hub
        (Front_state.Expose { mesh = data.mesh; raw; prune = true; read_at = Some order })
      |> Reported.apply_reported_state ~now:(Unix.gettimeofday ())
           ~agy_quiet:config.agy_quiet
      |> Reported.apply_copilot_hooks
      |> fun mesh ->
      config.blocking.run (fun () ->
          Listing_routes.apply_opencode_routes mesh
          |> Listing_routes.apply_history_identity config.providers.history_newest)
    else data.mesh
  in
  let mesh =
    config.blocking.run (fun () ->
        Listing_files.observe_names config.files mesh ~listed
          ~now:(Some observed_at))
  in
  let mesh, folders, restorable, durable =
    if listed && organisation_held then
      config.blocking.run (fun () ->
          record_listing config ~recorded mesh ~order ~read_at:(Unix.gettimeofday ()) read)
    else if listed then begin
      (* the host is read again, in this fiber; the files in a system thread;
         under app["organisation_lock"], which the lifecycle routes take *)
      App_locks.with_lock App_locks.organisation @@ fun () ->
      let read_at = Unix.gettimeofday () in
      let r = Listing_host.read config.host in
      config.blocking.run (fun () ->
          record_listing config ~recorded mesh ~order ~read_at r)
    end
    else (mesh, None, [], false)
  in
  let folders = Option.value folders ~default:data.folders in
  if durable then config.providers.release_pruning ();
  let hook_shadow =
    if listed then
      [ ("hook_shadow", Front_state.call hub Front_state.Event_report) ]
    else []
  in
  let stale = listed && order < !recorded in
  let live_open =
    List.filter_map
      (fun s ->
        match (member "name" s, member "created" s) with
        | `String n, ((`Int _ | `Float _) as c) -> Some (n, c)
        | _ -> None)
      raw
  in
  let opens = config.providers.opens (if stale then None else Some live_open) in
  if listed && not stale then
    Front_state.call hub
      (Front_state.Purge_board_signals
         (List.filter_map
            (fun (n, c) ->
              match Rows.finite_number c with
              | Some f -> Some (n, f)
              | None -> None)
            live_open));
  let ptyhost = raw <> [] || Listing_host.socket_exists config.host in
  let now = data.now in
  let management =
    config.blocking.run (fun () ->
        let recovery =
          `List (Listing_files.management_lost config.files ~now)
        in
        let projection =
          if listed then
            Listing_files.management config.files
              (Management_ledger.Listed
                 { mesh; external_ = data.external_; order = Some order })
              ~recovery ~now
          else
            Listing_files.management config.files Management_ledger.Unavailable
              ~recovery ~now
        in
        Listing_observability.enrich config.observability ~raw
          ~management:projection ~listed ~now:(Some now) ~monotonic:None)
  in
  let portfolio =
    let inventory =
      Mesh_project_reads.Portfolio.observed_inventory (`List mesh) ~listed
        ~observed_at:now
    in
    let inventory =
      Mesh_project_reads.Portfolio.collect_worktrees inventory ~root:config.root
        ~observed_at:now ~observer:config.observer
    in
    Mesh_project_reads.Portfolio.Store.attach config.portfolio inventory ~now
    |> Mesh_project_reads.Portfolio.inventory_to_json
  in
  let signals = signals_json (Front_state.call hub Front_state.Signals) in
  let top =
    [
      ("external", `List data.external_);
      ("client_capabilities", Listing_describe.client_capabilities config.describe);
      ("folders", folders);
      ( "moved",
        `Assoc
          (List.map (fun (k, v) -> ("t" ^ k, v)) (config.providers.moved ())) );
      ("opens", opens);
      ("home", `String config.home);
      ("now", `Float now);
      ("restorable", `List restorable);
    ]
    @ hook_shadow
    @ [
        ("ptyhost", `Bool ptyhost);
        ("management", management);
        ("portfolio", portfolio);
        ("signals", signals);
      ]
  in
  { Front_state.rows = mesh; top; listed }

(* ------------------------------------------------------------ extras *)

(* _update_notice: the host's notice, None for a reply without one; a failed
   request keeps the notice shown *)
let update_notice config =
  match
    (Front_state.effects config.hub).host
      (`Assoc [ ("op", `String "update_notice") ])
  with
  | Front_state.Reply (`Assoc _ as reply) when member "ok" reply = `Bool true
    -> (
      match member "update" reply with
      | `Assoc _ as u -> Some u
      | _ -> Some `Null)
  | Front_state.Reply _ | Front_state.Refused _ | Front_state.Refused_not_text
    ->
      Some `Null
  | Front_state.Unreachable -> None

let make_with_held config =
  (* _RECORDED: the order of the host list whose description the snapshot last recorded *)
  let recorded = ref 0.0 in
  ( (module struct
    let membership raw = membership config raw
    let round read = round config ~recorded read
    let unconfirmed () = config.providers.unconfirmed ()

    let extras () =
      {
        Front_state.update = update_notice config;
        session_requests = config.providers.session_requests ();
        agent_mail_consent = config.providers.agent_mail_consent ();
        forge_watch_requests = config.providers.forge_watch_requests ();
        forge_watch = config.providers.forge_watch ();
      }
  end : Front_state.PRODUCER),
    fun read -> round ~organisation_held:true config ~recorded read )

let make config = fst (make_with_held config)

(* ------------------------------------------------ _describe_with_hooks *)

(* [list_sessions(listed, False)] then [_apply_hook_state] (its history
   identity included) and [_apply_opencode_routes], in Python's order *)
let describe_with_hooks config ~prune raw =
  let data = config.blocking.run (fun () -> list_sessions config raw) in
  Front_state.call config.hub
    (Front_state.Expose { mesh = data.mesh; raw; prune; read_at = None })
  |> Reported.apply_reported_state ~now:(Unix.gettimeofday ())
       ~agy_quiet:config.agy_quiet
  |> Reported.apply_copilot_hooks
  |> fun mesh ->
  config.blocking.run (fun () ->
      Listing_routes.apply_opencode_routes
        (Listing_routes.apply_history_identity config.providers.history_newest
           mesh))
