(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Py = Lifecycle_py
module I = Mesh_identity

type json = Yojson.Safe.t

let max_entries = 200
let max_argv = 200
let max_arg_len = 4096
let keep_seconds = 14. *. 86400.
let mail_retention_seconds = 24. *. 3600.
let clean = Lifecycle_text.clean

let alnum = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' -> true | _ -> false
let hex = function '0' .. '9' | 'a' .. 'f' -> true | _ -> false

module Name = struct
  type t = string

  let of_string s =
    if Py.fullmatch_class (fun c -> alnum c || c = '_' || c = '-') ~min:1 ~max:48 s then Some s else None
end

module Sid = struct
  type t = string

  let of_string s =
    let n = String.length s in
    if n >= 8 && n <= 64 && alnum s.[0] && String.for_all (fun c -> alnum c || c = '_' || c = '-') s then Some s
    else None
end

module Nonce = struct
  type t = string

  let of_string s = if Py.fullmatch_class hex ~min:32 ~max:32 s then Some s else None
end

module Account = struct
  type t = string

  let of_string s =
    if Py.fullmatch_class (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false) ~min:1 ~max:32 s then
      Some s
    else None
end

module Revision = struct
  type t = string

  let of_string s = if Py.is_hex64 s then Some s else None
end

module Host = struct
  type t = string

  let digits min max s = Py.fullmatch_class (function '0' .. '9' -> true | _ -> false) ~min ~max s

  let of_json = function
    | `String s -> (
        match String.index_opt s ':' with
        | Some i when digits 1 10 (String.sub s 0 i) && digits 1 20 (String.sub s (i + 1) (String.length s - i - 1)) ->
            Some s
        | _ -> None)
    | _ -> None
end

type agent_kind = Claude | Codex | Pi | Opencode | Gemini | Agy | Copilot | Vibe

let agent_kinds = [ Claude; Codex; Pi; Opencode; Gemini; Agy; Copilot; Vibe ]

let agent_kind_name = function
  | Claude -> "claude"
  | Codex -> "codex"
  | Pi -> "pi"
  | Opencode -> "opencode"
  | Gemini -> "gemini"
  | Agy -> "agy"
  | Copilot -> "copilot"
  | Vibe -> "vibe"

let agent_kind_of : json -> agent_kind option = function
  | `String s -> List.find_opt (fun k -> agent_kind_name k = s) agent_kinds
  | _ -> None

type identity_source = Unset | Null_source | Hooks | Argv

type agent = {
  kind : agent_kind;
  session_id : Sid.t option;
  argv : string list;
  identity_source : identity_source;
  started : json option;
}

type org = { label : string option; folder : string option; rank : json option }
type marker = { nonce : Nonce.t; marker_created : json option;
  ordinary_resumed : bool option; ordinary_reason : string option; artifacts_empty_confirmed : bool option;
  ordinary_prepared : bool option; ordinary_org_state : string option; target_name : Name.t option }

type entry = {
  name : Name.t;
  cwd : string;
  created : json;
  agent : agent option;
  cmd : string option;
  lost_at : json option;
  org : org;
  account : Account.t option;
  account_context_revision : Revision.t option;
  default_context_revision : Revision.t option;
  restoring : marker option;
  first_interaction_nonce : string option;
}

type state = { host : Host.t option; live : entry list; lost : entry list }

let empty = { host = None; live = []; lost = [] }
let positive j = Py.is_number j && Py.to_float j > 0.

(* ------------------------------------------------------------ entries *)

let valid_org (raw : json) =
  let raw = match raw with `Assoc _ -> raw | _ -> `Assoc [] in
  let text key = match Py.get raw key with `String s -> ( match clean s with "" -> None | c -> Some c) | _ -> None in
  let rank =
    match Py.get raw "rank" with
    | `Int r when r >= 0 -> Some (`Int r)
    | `Intlit s when String.length s > 0 && s.[0] <> '-' -> Some (`Intlit s)
    | _ -> None
  in
  { label = text "label"; folder = text "folder"; rank }

let string_opt = function `String s -> Some s | _ -> None

let valid_agent (raw : json) =
  match raw with
  | `Assoc _ -> (
      match (agent_kind_of (Py.get raw "type"), Py.get raw "session_id", Py.get raw "argv") with
      | Some kind, sid, `List argv
        when (match sid with `Null -> true | `String s -> Sid.of_string s <> None | _ -> false)
             && List.length argv <= max_argv
             && List.for_all (function `String a -> Py.code_points a <= max_arg_len | _ -> false) argv ->
          let identity_source =
            match Py.get raw "identity_source" with `String "hooks" -> Hooks | `String "argv" -> Argv | _ -> Unset
          in
          let started = match Py.get raw "started" with s when positive s -> Some s | _ -> None in
          Some
            (Some
               {
                 kind;
                 session_id = string_opt sid;
                 argv = List.filter_map string_opt argv;
                 identity_source;
                 started;
               })
      | _ -> None)
  | _ -> None

let valid_marker (raw : json) =
  match Py.get raw "nonce" with
  | `String n -> (
      match Nonce.of_string n with
      | Some nonce ->
          let c = Py.get raw "created" in
          let flag key = match Py.get raw key with `Bool value -> Some value | _ -> None in
          Some { nonce; marker_created = (if Py.is_number c then Some c else None);
                 ordinary_resumed = flag "ordinary_resumed";
                 ordinary_reason = string_opt (Py.get raw "ordinary_reason");
                 artifacts_empty_confirmed = flag "artifacts_empty_confirmed";
                 ordinary_prepared = flag "ordinary_prepared";
                 ordinary_org_state = string_opt (Py.get raw "ordinary_org_state");
                 target_name = (match Py.get raw "target_name" with `String n -> Name.of_string n | _ -> None) }
      | None -> None)
  | _ -> None

let valid_intent_row row =
  let marker = Py.get row "restoring" in
  let optional_bool key = match Py.get marker key with `Null | `Bool _ -> true | _ -> false in
  let optional_string key = match Py.get marker key with `Null | `String _ -> true | _ -> false in
  (match Py.get row "name" with `String name -> Option.is_some (Name.of_string name) | _ -> false)
  && Py.is_number (Py.get row "created")
  && Option.is_some (valid_marker marker)
  && (match Py.get marker "created" with `Null -> true | value -> Py.is_number value)
  && optional_bool "ordinary_resumed" && optional_bool "ordinary_prepared"
  && optional_bool "artifacts_empty_confirmed" && optional_string "ordinary_reason"
  && (match Py.get marker "target_name" with `Null -> true | `String name -> Option.is_some (Name.of_string name) | _ -> false)
  && (match Py.get marker "ordinary_org_state" with `Null | `String ("pending" | "attempted" | "done") -> true | _ -> false)
  && (Py.get marker "ordinary_resumed" <> `Null || Py.get marker "ordinary_org_state" <> `Null)

let is_abs s = String.length s > 0 && s.[0] = '/' && not (String.contains s '\000')

let valid_entry (raw : json) =
  match raw with
  | `Assoc pairs -> (
      let name = Py.get raw "name" and cwd = Py.get raw "cwd" and cmd = Py.get raw "cmd" in
      let lost_at = Py.get raw "lost_at" and created = Py.get raw "created" in
      (* A missing "agent" key raises KeyError in Python; the entry is dropped here. *)
      let agent = if List.mem_assoc "agent" pairs then match Py.get raw "agent" with `Null -> Some None | a -> valid_agent a else None in
      match (string_opt name, string_opt cwd, agent) with
      | Some name, Some cwd, Some agent
        when Name.of_string name <> None && is_abs cwd && Py.is_number created
             && (match cmd with `Null | `String _ -> true | _ -> false)
             && (lost_at = `Null || Py.is_number lost_at) -> (
          let account, account_rev =
            match Py.get raw "account" with
            | `String a when Account.of_string a <> None ->
                let rev = match Py.get raw "account_context_revision" with `String r -> Revision.of_string r | _ -> None in
                (Account.of_string a, rev)
            | _ -> (None, None)
          in
          let default_rev =
            match Py.get raw "default_context_revision" with
            | `Null -> Ok None
            | `String r when Py.get raw "account" = `Null && Revision.of_string r <> None -> Ok (Revision.of_string r)
            | _ -> Error ()
          in
          match default_rev with
          | Error () -> None
          | Ok default_context_revision ->
              Some
                {
                  name;
                  cwd;
                  created;
                  agent;
                  cmd = (match cmd with `String c -> ( match clean c with "" -> None | c -> Some c) | _ -> None);
                  lost_at = (match lost_at with `Null -> None | l -> Some l);
                  org = valid_org (Py.get raw "org");
                  account;
                  account_context_revision = account_rev;
                  default_context_revision;
                  restoring = valid_marker (Py.get raw "restoring");
                  first_interaction_nonce = (match Py.get raw "first_interaction_nonce" with
                    | `String n when Nonce.of_string n <> None -> Some n | _ -> None);
                })
      | _ -> None)
  | _ -> None

let opt f = function Some v -> f v | None -> `Null
let str s = `String s

let agent_to_json a : json =
  `Assoc
    ([ ("type", str (agent_kind_name a.kind)); ("session_id", opt str a.session_id); ("argv", `List (List.map str a.argv)) ]
    @ (match a.identity_source with
      | Unset -> []
      | Null_source -> [ ("identity_source", `Null) ]
      | Hooks -> [ ("identity_source", str "hooks") ]
      | Argv -> [ ("identity_source", str "argv") ])
    @ match a.started with Some s -> [ ("started", s) ] | None -> [])

let org_to_json o : json =
  `Assoc [ ("label", opt str o.label); ("folder", opt str o.folder); ("rank", opt Fun.id o.rank) ]

let entry_to_json e : json =
  `Assoc
    ([
       ("name", str e.name);
       ("cwd", str e.cwd);
       ("created", e.created);
       ("agent", opt agent_to_json e.agent);
       ("cmd", opt str e.cmd);
       ("lost_at", opt Fun.id e.lost_at);
       ("org", org_to_json e.org);
     ]
    @ (match e.account with Some a -> [ ("account", str a) ] | None -> [])
    @ (match e.account_context_revision with Some r -> [ ("account_context_revision", str r) ] | None -> [])
    @ (match e.first_interaction_nonce with Some n -> [ ("first_interaction_nonce", str n) ] | None -> [])
    @ (match e.default_context_revision with Some r -> [ ("default_context_revision", str r) ] | None -> [])
    @
    match e.restoring with
    | Some m ->
        [ ("restoring", `Assoc (("nonce", str m.nonce) ::
           (Option.to_list (Option.map (fun v -> ("created", v)) m.marker_created)
            @ Option.to_list (Option.map (fun v -> ("ordinary_resumed", `Bool v)) m.ordinary_resumed)
            @ Option.to_list (Option.map (fun v -> ("ordinary_reason", str v)) m.ordinary_reason)
            @ Option.to_list (Option.map (fun v -> ("ordinary_prepared", `Bool v)) m.ordinary_prepared)
            @ Option.to_list (Option.map (fun v -> ("ordinary_org_state", str v)) m.ordinary_org_state)
            @ Option.to_list (Option.map (fun v -> ("target_name", str v)) m.target_name)
            @ Option.to_list (Option.map (fun v -> ("artifacts_empty_confirmed", `Bool v)) m.artifacts_empty_confirmed)))) ]
    | None -> [])

let shells = [ "sh"; "bash"; "zsh"; "fish"; "dash"; "ash"; "ksh"; "csh"; "tcsh" ]

let basename p = match String.rindex_opt p '/' with Some i -> String.sub p (i + 1) (String.length p - i - 1) | None -> p

let lstrip_dash s =
  let n = String.length s in
  let i = ref 0 in
  while !i < n && s.[!i] = '-' do incr i done;
  String.sub s !i (n - !i)

(* _running: the foreground command worth showing, None for a bare shell prompt. *)
let running (cmd : json) : json =
  let text = match cmd with `String s -> s | _ -> "" in
  let first = match String.index_opt text ' ' with Some i -> String.sub text 0 i | None -> text in
  if List.mem (basename (lstrip_dash first)) shells then `Null
  else match clean text with "" -> `Null | c -> `String c

let identity_source_of_listing (agent : json) : json =
  match Py.get agent "identity_source" with
  | `String s when String.ends_with ~suffix:"_hook" s || String.ends_with ~suffix:"_hooks" s -> str "hooks"
  | `String s when String.starts_with ~prefix:"argv" s -> str "argv"
  | _ -> `Null

let saved_argv session agent =
  let argv = Py.get agent "argv" in
  match (Py.get session "startup_arguments_digest", argv) with
  | `String proof, `List args when List.for_all (function `String _ -> true | _ -> false) args ->
      `List (List.filter_map string_opt args |> Startup_arguments.strip proof |> List.map str)
  | _ -> if Py.truthy argv then argv else `List []

let entry_of (session : json) =
  let agent = Py.get session "agent" in
  let kept : json =
    if not (Py.truthy agent) then `Null
    else
      `Assoc
        [
          ("type", Py.get agent "type");
          ("session_id", if Py.get agent "identity_source" = `String "history_cwd" then `Null else Py.get agent "session_id");
          ("argv", saved_argv session agent);
          ("identity_source", identity_source_of_listing agent);
          ("started", Py.get agent "started");
        ]
  in
  valid_entry
    (`Assoc
      [
        ("name", Py.get session "name");
        ("cwd", Py.get session "cwd");
        ("created", Py.get session "created");
        ("agent", kept);
        ("cmd", if Py.truthy agent then `Null else running (Py.get session "cmd"));
        ("lost_at", `Null);
        ("org", `Assoc (List.map (fun k -> (k, Py.get session k)) [ "label"; "folder"; "rank" ]));
        ("account", Py.get session "account");
        ("account_context_revision", Py.get session "account_context_revision");
        ("default_context_revision", Py.get session "default_context_revision");
        ("first_interaction_nonce", Py.get session "first_interaction_nonce");
      ])

let entries (raw : json) = match raw with `List l -> List.filter_map valid_entry l | _ -> []

let readable_source = function
  | `Missing -> true
  | `Unreadable -> false
  | `Text text -> (match Py.decode text with
      | Some (`Assoc fields) -> List.for_all (fun key -> match List.assoc_opt key fields with
          | None | Some (`List _) -> true | Some _ -> false) ["live"; "lost"]
      | _ -> false)

let load source =
  let raw = match source with `Text t -> ( match Py.decode t with Some (`Assoc _ as r) -> r | _ -> `Assoc []) | _ -> `Assoc [] in
  { host = Host.of_json (Py.get raw "host"); live = entries (Py.get raw "live"); lost = entries (Py.get raw "lost") }

let state_to_json s : json =
  `Assoc
    [
      ("version", `Int 1);
      ("host", opt str s.host);
      ("live", `List (List.map entry_to_json s.live));
      ("lost", `List (List.map entry_to_json s.lost));
    ]

let state_equal a b = Py.equal (state_to_json a) (state_to_json b)
let key e = (e.name, e.created)
let same_key (n1, c1) (n2, c2) = Py.equal n1 n2 && Py.equal c1 c2
let entry_key e = (str e.name, e.created)

(* ------------------------------------------------------- recording *)

let same_process_slack = 2.
let known_start a = match a.started with Some s -> positive s | None -> false

let same_process previous agent =
  match (previous.started, agent.started) with
  | Some b, Some n when positive b && positive n -> Some (Float.abs (Py.to_float b -. Py.to_float n) <= same_process_slack)
  | _ -> None

let hooked_types = [ Copilot; Opencode; Gemini; Agy; Vibe ]

let keep_hooked_conversation old live =
  let before k =
    (* dict: a repeated key keeps its last value *)
    List.fold_left (fun acc e -> if same_key (entry_key e) k then Some e.agent else acc) None old.live
  in
  List.map
    (fun entry ->
      match (entry.agent, before (entry_key entry)) with
      | Some agent, Some (Some previous) when List.mem agent.kind hooked_types && previous.kind = agent.kind -> (
          let same = if (not (known_start previous)) && known_start agent then Some true else same_process previous agent in
          match (same, previous.session_id) with
          | Some false, _ | _, None -> entry
          | _, Some _ ->
              let hooked_over_other = previous.identity_source = Hooks && agent.identity_source <> Hooks in
              if agent.session_id = None || (same = Some true && hooked_over_other) then
                let source = match previous.identity_source with Unset | Null_source -> Null_source | s -> s in
                { entry with agent = Some { agent with session_id = previous.session_id; identity_source = source } }
              else entry)
      | _ -> entry)
    live

let rec take n = function [] -> [] | x :: r -> if n <= 0 then [] else x :: take (n - 1) r

(* A dict keyed by name: a repeated name keeps its first place and its last value. *)
let put_by_name l e =
  if List.exists (fun x -> x.name = e.name) l then List.map (fun x -> if x.name = e.name then e else x) l else l @ [ e ]

let advance old ~seen ~live ~now ~host =
  let in_seen e = List.exists (same_key (entry_key e)) seen in
  let tracked e = List.exists (fun l -> same_key (entry_key l) (entry_key e)) live in
  let kept_before = List.filter in_seen old.live in
  let gone = List.filter (fun e -> not (in_seen e)) old.live in
  let lost =
    List.fold_left put_by_name []
      (List.filter
         (fun e -> match e.lost_at with None -> true | Some l -> now -. Py.to_float l < keep_seconds)
         old.lost)
  in
  let restarted =
    match (host, old.host) with Some h, Some o -> h <> o | _ -> gone <> [] && kept_before = []
  in
  let lost = if restarted then List.fold_left (fun l e -> put_by_name l { e with lost_at = Some (`Float now) }) lost gone else lost in
  let carried = List.filter (fun e -> not (tracked e)) kept_before in
  let lost =
    take max_entries
      (List.stable_sort (fun a b -> Py.compare_num b.created a.created) lost)
  in
  {
    host = (match host with Some _ -> host | None -> old.host);
    live = List.stable_sort (fun a b -> String.compare a.name b.name) (live @ carried);
    lost;
  }

let record old ~mesh ?seen ~now ~host () =
  let seen =
    match seen with Some s -> s | None -> List.map (fun s -> (Py.get s "name", Py.get s "created")) mesh
  in
  let live = keep_hooked_conversation old (List.filter_map entry_of mesh) in
  advance old ~seen ~live ~now ~host:(Host.of_json host)

(* ------------------------------------------------------------ offers *)

type usable = entry -> bool

let resolved_identity registry e =
  match e.agent with
  | None -> (e, None)
  | Some agent ->
      let resolution =
        I.resolve registry ~name:e.name ~created:(Py.to_float e.created) ~agent:(agent_kind_name agent.kind)
      in
      let sid, contested =
        match resolution with
        | I.No_entry -> (agent.session_id, false)
        | I.Resolved id -> (Sid.of_string id, false)
        | I.Contested_entry -> (None, true)
      in
      if e.account_context_revision <> None && sid <> agent.session_id then
        ({ e with agent = Some { agent with session_id = None } }, Some `Contested)
      else
        let reason = if contested then Some `Contested else if sid = None then Some `Unknown else None in
        ({ e with agent = Some { agent with session_id = sid } }, reason)

let public ~usable registry entries =
  List.filter usable entries
  |> List.map (fun e -> fst (resolved_identity registry e))
  |> List.map (fun e ->
         `Assoc
           [
             ("name", str e.name);
             ("cwd", str e.cwd);
             ("created", e.created);
             ("agent", match e.agent with Some a -> str (agent_kind_name a.kind) | None -> `Null);
             ("resumable", `Bool (match e.agent with Some { session_id = Some _; _ } -> true | _ -> false));
             ("running", opt str e.cmd);
           ])

let provisional s =
  List.fold_left
    (fun acc e ->
      let k = (e.name, e.created) in
      let v : json =
        `Assoc
          [
            ( "agent",
              match e.agent with
              | Some a -> `Assoc [ ("type", str (agent_kind_name a.kind)); ("session_id", opt str a.session_id) ]
              | None -> `Null );
            ("cmd", opt str e.cmd);
          ]
      in
      if List.exists (fun ((n, c), _) -> n = e.name && Py.equal c e.created) acc then
        List.map (fun ((n, c), x) -> if n = e.name && Py.equal c e.created then ((n, c), v) else ((n, c), x)) acc
      else acc @ [ (k, v) ])
    [] s.live

let lexi cmps = List.fold_left (fun acc c -> if acc <> 0 then acc else Lazy.force c) 0 cmps

let management_lost s ~now =
  let out =
    List.filter_map
      (fun e ->
        match e.lost_at with
        | Some l when Py.is_number l && 0. <= now -. Py.to_float l && now -. Py.to_float l < keep_seconds ->
            Some (e, l)
        | _ -> None)
      s.lost
  in
  let bounded =
    take max_entries
      (List.stable_sort
         (fun (a, la) (b, lb) ->
           lexi
             [
               lazy (Py.compare_num b.created a.created);
               lazy (String.compare a.name b.name);
               lazy (Py.compare_num lb la);
             ])
         out)
  in
  List.stable_sort
    (fun (a, la) (b, lb) ->
      lexi
        [
          lazy (Py.compare_num lb la);
          lazy (String.compare a.name b.name);
          lazy (Py.compare_num a.created b.created);
        ])
    bounded
  |> List.map (fun (e, l) ->
         `Assoc
           [
             ("name", str e.name);
             ("created", e.created);
             ("agent_type", str (match e.agent with Some a -> agent_kind_name a.kind | None -> "unknown"));
             ("lost_at", l);
           ])

let lost_entry ~usable s name = List.find_opt (fun e -> e.name = name && usable e) s.lost

let mail_retention_ended e ~now =
  match e.lost_at with Some l -> now -. Py.to_float l > mail_retention_seconds | None -> false

let by_rank s names =
  let rank n = List.fold_left (fun acc e -> if e.name = n then Some e.org.rank else acc) None s.lost in
  let key n = match rank n with Some (Some r) -> (false, r) | _ -> (true, `Int 0) in
  List.stable_sort
    (fun a b ->
      let (na, ra), (nb, rb) = (key a, key b) in
      match Bool.compare na nb with 0 -> Py.compare_num ra rb | c -> c)
    names

let retained_offers source ~now ~retention =
  match source with
  | `Missing -> Some []
  | `Unreadable -> None
  | `Text text -> (
      match Py.decode text with
      | Some (`Assoc pairs as raw) ->
          let listy k = match List.assoc_opt k pairs with None | Some (`List _) -> true | Some _ -> false in
          if not (listy "live" && listy "lost") then None
          else
            Some
              (entries (Py.get raw "live") @ entries (Py.get raw "lost")
              |> List.filter_map (fun e ->
                     match e.agent with
                     | Some a
                       when match e.lost_at, retention with
                            | None, _ | _, None -> true
                            | Some l, Some retention -> now -. Py.to_float l <= retention ->
                         Some
                           (`Assoc [ ("id", str e.name); ("created", e.created); ("agent", str (agent_kind_name a.kind)) ])
                     | _ -> None))
      | _ -> None)

let mail_offers source ~now = retained_offers source ~now ~retention:(Some mail_retention_seconds)
let watch_offers ?(intents = `Missing) source ~now =
  let records = match intents with
    | `Missing -> Some []
    | `Unreadable -> None
    | `Text text -> (match Py.decode text with
        | Some (`List rows) ->
            let parse row =
              let raw = Py.get row "restoring" in
              match Py.get row "name", Py.get row "created", valid_marker raw with
              | `String n, created, Some marker when valid_intent_row row -> Some (n, created, marker)
              | _ -> None in
            let parsed = List.filter_map parse rows in
            if List.length parsed = List.length rows then Some parsed else None
        | _ -> None) in
  match retained_offers source ~now ~retention:None, records with
  | Some offers, Some records ->
      let state = load source in
      let invalid = ref false in
      let targets = List.filter_map (fun e ->
          match e.agent, e.restoring with
          | Some agent, Some marker ->
              let matches = List.filter (fun (n, created, saved) -> n = (e.name :> string)
                  && Py.equal created e.created && saved.nonce = marker.nonce) records in
              let marker = match matches with
                | [] -> marker
                | [ (_, _, saved) ] ->
                    (match marker.marker_created, saved.marker_created, marker.target_name, saved.target_name with
                    | Some a, Some b, _, _ when not (Py.equal a b) -> invalid := true
                    | _, _, Some a, Some b when a <> b -> invalid := true
                    | _ -> ());
                    { marker with
                      marker_created = (match saved.marker_created with Some _ as c -> c | None -> marker.marker_created);
                      target_name = (match saved.target_name with Some _ as n -> n | None -> marker.target_name) }
                | _ -> invalid := true; marker in
              (match marker.target_name, marker.marker_created with
              | Some name, Some created -> Some (`Assoc [ ("id", str name); ("created", created); ("agent", str (agent_kind_name agent.kind)) ])
              | None, Some _ when marker.ordinary_resumed <> Some false -> invalid := true; None
              | _ -> None)
          | _ -> None) state.lost in
      if !invalid then None else Some (offers @ targets)
  | _ -> None

let drop_lost s names ~required =
  if required && not (List.for_all (fun n -> List.exists (fun e -> e.name = n) s.lost) names) then Error `No_such_offer
  else Ok { s with lost = List.filter (fun e -> not (List.mem e.name names)) s.lost }

let forget_live s name created =
  {
    s with
    live =
      List.filter
        (fun e -> e.name <> name || match created with Some c -> not (Py.equal e.created c) | None -> false)
        s.live;
  }

let rename_folder s ~old_name ~new_name =
  let o = clean old_name and n = clean new_name in
  if o = "" || n = "" || o = n then None
  else
    let migrate = List.map (fun e -> if e.org.folder = Some o then { e with org = { e.org with folder = Some n } } else e) in
    Some { s with live = migrate s.live; lost = migrate s.lost }

(* --------------------------------------------------------- expected *)

type expected_kind = Agent of agent_kind | Shell

type expected = {
  e_name : Name.t;
  e_created : json;
  agent_kind : expected_kind;
  resume_id : Sid.t option;
  e_cwd : string;
}

type expected_error = Not_closed | Bad_name | Bad_created | Bad_kind | Bad_resume_id | Shell_resume_id | Bad_cwd

let expected_keys = [ "name"; "created"; "agent_kind"; "resume_id"; "cwd" ]

let expected_error_message = function
  | Not_closed -> "expected: an object with exactly " ^ String.concat ", " expected_keys
  | Bad_name -> "expected.name: a session name"
  | Bad_created -> "expected.created: a finite number"
  | Bad_kind -> "expected.agent_kind: one of " ^ String.concat ", " (List.map agent_kind_name agent_kinds @ [ "shell" ])
  | Bad_resume_id -> "expected.resume_id: null or a conversation id"
  | Shell_resume_id -> "expected.resume_id: a shell has none"
  | Bad_cwd -> "expected.cwd: an absolute path"

let parse_expected (raw : json) =
  match raw with
  | `Assoc pairs
    when List.length pairs = List.length expected_keys && List.for_all (fun k -> List.mem_assoc k pairs) expected_keys
    -> (
      let get k = List.assoc k pairs in
      let ( let* ) = Result.bind in
      let* name = match get "name" with `String s -> Option.to_result ~none:Bad_name (Name.of_string s) | _ -> Error Bad_name in
      let created = get "created" in
      let* () = if Py.is_number created then Ok () else Error Bad_created in
      let* kind =
        match get "agent_kind" with
        | `String "shell" -> Ok Shell
        | k -> ( match agent_kind_of k with Some k -> Ok (Agent k) | None -> Error Bad_kind)
      in
      let* sid =
        match get "resume_id" with
        | `Null -> Ok None
        | `String s -> ( match Sid.of_string s with Some s -> Ok (Some s) | None -> Error Bad_resume_id)
        | _ -> Error Bad_resume_id
      in
      let* () = if sid <> None && kind = Shell then Error Shell_resume_id else Ok () in
      match get "cwd" with
      | `String cwd when Py.code_points cwd > 0 && Py.code_points cwd <= 4096 && is_abs cwd ->
          Ok { e_name = name; e_created = created; agent_kind = kind; resume_id = sid; e_cwd = cwd }
      | _ -> Error Bad_cwd)
  | _ -> Error Not_closed

let expected_kind_name = function Shell -> "shell" | Agent k -> agent_kind_name k

let expected_to_json x : json =
  `Assoc
    [
      ("name", str x.e_name);
      ("created", x.e_created);
      ("agent_kind", str (expected_kind_name x.agent_kind));
      ("resume_id", opt str x.resume_id);
      ("cwd", str x.e_cwd);
    ]

let offer_mismatch e x =
  let actual_kind = match e.agent with Some a -> Agent a.kind | None -> Shell in
  let actual_sid = match e.agent with Some a -> a.session_id | None -> None in
  List.filter_map
    (fun (k, same) -> if same then None else Some k)
    [
      ("name", e.name = x.e_name);
      ("created", Py.equal e.created x.e_created);
      ("agent_kind", actual_kind = x.agent_kind);
      ("resume_id", actual_sid = x.resume_id);
      ("cwd", e.cwd = x.e_cwd);
    ]

let legacy_rebind_offers ~usable registry s =
  List.filter_map
    (fun e ->
      match (e.account, e.agent) with
      | Some account, Some ({ kind = Claude | Codex; _ } as a)
        when usable e && e.account_context_revision = None && e.restoring = None -> (
          (* The conversation a restore resumes: the registry's first, a contested one is not offered. *)
          match resolved_identity registry e with
          | { agent = Some { session_id = Some sid; _ }; _ }, None ->
              Some
                (`Assoc
                  [
                    ( "expected",
                      `Assoc
                        [
                          ("name", str e.name);
                          ("created", e.created);
                          ("agent_kind", str (agent_kind_name a.kind));
                          ("resume_id", str sid);
                          ("cwd", str e.cwd);
                        ] );
                    ("previous_account", str account);
                  ])
          | _ -> None)
      | _ -> None)
    s.lost

let entry_equal a b = Py.equal (entry_to_json a) (entry_to_json b)

let rebind_offer ~usable registry s x ~original account revision =
  match List.find_opt (fun e -> e.name = x.e_name && usable e) s.lost with
  | Some e
    when entry_equal e original && offer_mismatch (fst (resolved_identity registry e)) x = [] && e.account <> None && e.account_context_revision = None
         && e.restoring = None ->
      let replaced = ref false in
      let lost =
        List.map
          (fun x ->
            if (not !replaced) && x == e then (
              replaced := true;
              { e with account = Some account; account_context_revision = Some revision })
            else x)
          s.lost
      in
      Ok { s with lost }
  | _ -> Error `Offer_changed

(* ------------------------------------------------------------ restore *)

let set_marker s (name, created) marker =
  if not (List.exists (fun e -> e.name = name && Py.equal e.created created) s.lost) then Error `No_such_offer
  else
    Ok
      {
        s with
        lost = List.map (fun e -> if e.name = name && Py.equal e.created created then { e with restoring = marker } else e) s.lost;
      }

module Restore = struct
  type unmarked
  type intent
  type bound
  type 'phase offer = entry
  type classified = Unmarked of unmarked offer | Intent of intent offer | Bound of bound offer

  let classify e =
    match e.restoring with
    | None -> Unmarked e
    | Some { marker_created = None; _ } -> Intent e
    | Some { marker_created = Some _; _ } -> Bound e

  let entry e = e
  let nonce_of e = match e.restoring with Some m -> m.nonce | None -> assert false
  let intent_nonce = nonce_of
  let bound_nonce = nonce_of

  let begin_ ?ordinary_resumed ?ordinary_reason ?artifacts_empty_confirmed s e nonce =
    let ordinary_prepared = Option.map (fun _ -> true) ordinary_resumed in
    let ordinary_org_state =
      if Option.is_some ordinary_resumed || Option.is_some artifacts_empty_confirmed then Some "pending" else None in
    let m = { nonce; marker_created = None; ordinary_resumed; ordinary_reason; artifacts_empty_confirmed; ordinary_prepared; ordinary_org_state; target_name = None } in
    Result.map (fun s -> (s, { e with restoring = Some m })) (set_marker s (key e) (Some m))

  let bind ?target_name s e ~created =
    let m = { (Option.get e.restoring) with marker_created = Some created; target_name } in
    Result.map (fun s -> (s, { e with restoring = Some m })) (set_marker s (key e) (Some m))

  let bind_target s e target_name =
    let m = { (Option.get e.restoring) with target_name = Some target_name } in
    Result.map (fun s -> (s, { e with restoring = Some m })) (set_marker s (key e) (Some m))

  let mark_sent s e =
    let m = { (Option.get e.restoring) with ordinary_prepared = Some false } in
    Result.map (fun s -> (s, { e with restoring = Some m })) (set_marker s (key e) (Some m))

  let mark_org s e state =
    let m = { (Option.get e.restoring) with ordinary_org_state = Some state } in
    Result.map (fun s -> (s, { e with restoring = Some m })) (set_marker s (key e) (Some m))

  let withdraw s e = set_marker s (key e) None

  let session_of listed offer =
    let e = match offer with `Intent e | `Bound e -> e in
    let m = match e.restoring with Some m -> m | None -> assert false in
    let target = match m.ordinary_resumed with
      | Some _ -> (match List.filter (fun s -> Py.get (Py.get s "meta") "nonce" = str m.nonce) listed with
          | [ live ] -> Some live | _ -> None)
      | None -> List.find_opt (fun s -> Py.get s "name" = str e.name) listed
    in
    match target with
    | Some live when Py.get (Py.get live "meta") "nonce" = str m.nonce -> (
        match m.marker_created with
        | Some c when not (Py.equal (Py.get live "created") c) -> None
        | _ -> Some live)
    | _ -> None
end

(* ----------------------------------------------------------- identity *)

let formats : I.formats =
  let uuid = I.Format.uuid in
  [
    ("claude", uuid);
    ("codex", uuid);
    ("pi", uuid);
    ("gemini", uuid);
    ("copilot", uuid);
    ("vibe", uuid);
    ("opencode", I.Format.prefixed ~prefix:"ses_" ~min:8 ~max:60);
    ("agy", I.Format.token ~min:8 ~max:64);
  ]

let nonce_for nonces k = List.fold_left (fun acc (k', n) -> if same_key k k' then `String n else acc) `Null nonces

let listing_claims mesh ~nonces =
  List.filter_map
    (fun session ->
      let agent = match Py.get session "agent" with a when Py.truthy a -> a | _ -> `Assoc [] in
      match Py.get agent "identity_source" with
      | `String (("open_rollout" | "pid_metadata") as source) when Py.truthy (Py.get agent "session_id") ->
          let k = (Py.get session "name", Py.get session "created") in
          I.claim_of_json ~formats
            (`Assoc
              [
                ("session", `Assoc [ ("name", fst k); ("created", snd k); ("nonce", nonce_for nonces k) ]);
                ("agent", Py.get agent "type");
                ("id", Py.get agent "session_id");
                ("source", str "observed");
                ("evidence", str ("observed:" ^ source));
                ("agent_started", Py.get agent "started");
                ("holds_open", `Bool (source = "open_rollout"));
              ])
      | _ -> None)
    mesh

let migrated_identities s ~now =
  List.fold_left
    (fun registry e ->
      match e.agent with
      | Some ({ session_id = Some sid; _ } as a) -> (
          let exact =
            match a.identity_source with
            | Hooks -> Some "hooks"
            | (Unset | Null_source) when a.kind = Claude -> Some "pid_metadata"
            | _ -> None
          in
          match exact with
          | None -> registry
          | Some exact -> (
              match
                I.claim_of_json ~formats
                  (`Assoc
                    [
                      ("session", `Assoc [ ("name", str e.name); ("created", e.created); ("nonce", `Null) ]);
                      ("agent", str (agent_kind_name a.kind));
                      ("id", str sid);
                      ("source", str "observed");
                      ("evidence", str ("migrated:" ^ exact));
                      ("agent_started", opt Fun.id a.started);
                    ])
              with
              | Some claim -> I.merge ~formats registry claim ~now
              | None -> registry))
      | _ -> registry)
    I.empty (s.live @ s.lost)

let listed_since (registry : I.registry) listed ~read_at =
  match (listed, read_at) with
  | Some listed, Some read_at ->
      Some (listed @ List.filter_map (fun (e : I.entry) -> if e.observed_at > read_at then Some e.session else None) registry.entries)
  | _ -> listed

let incarnation name created nonce =
  I.incarnation_of_json (`Assoc [ ("name", name); ("created", created); ("nonce", nonce) ])

module Holder_carry = struct
  type standing = Outstanding | Settled
  type t = { added : I.entry; standing : standing }
  type refusal = Registry_full

  (* The new incarnation known by its created alone: every host list read
     after the stop names it so, with or without the nonce, and it is never
     one incarnation with an entry keyed by the nonce alone (which would make
     the two one entry). *)
  let carry (registry : I.registry) ~(stopped : I.incarnation) ~created ~now =
    match stopped.created with
    | None -> Ok (registry, None)
    | Some _ -> (
        let next = { I.name = stopped.name; created = Some created; nonce = None } in
        let holds (e : I.entry) =
          e.state = I.Active && Option.is_some e.id && I.same_incarnation e.session stopped
        in
        match List.find_opt holds registry.entries with
        | None -> Ok (registry, None)
        | Some _ when List.exists (fun (e : I.entry) -> I.same_incarnation e.session next) registry.entries ->
            (* an entry already names the new created *)
            Ok (registry, None)
        | Some _ when List.length registry.entries >= I.max_entries ->
            (* one more entry would be past what a read keeps (by file
               position): refused, nothing evicted *)
            Error Registry_full
        | Some before ->
            let session =
              match before.session.created with
              | Some _ -> { before.session with created = Some created }
              | None -> next
            in
            let added = { before with session; observed_at = now } in
            let entries = List.concat_map (fun e -> if e == before then [ e; added ] else [ e ]) registry.entries in
            Ok ({ registry with entries }, Some { added; standing = Outstanding }))

  let kept t = t.added.session
  let settled t = { t with standing = Settled }

  (* A settled carry still covers the host lists read before it. *)
  let covers t ~read_at =
    match t.standing with Outstanding -> true | Settled -> read_at <= t.added.observed_at

  let retained (registry : I.registry) t =
    match t.standing with
    | Outstanding -> true
    | Settled -> List.exists (fun (e : I.entry) -> I.same_incarnation e.session t.added.session) registry.entries

  let release (registry : I.registry) t =
    if List.exists (fun e -> e = t.added) registry.entries then
      { registry with entries = List.filter (fun e -> e <> t.added) registry.entries }
    else registry
end

let record_change ~carried ~mesh ~nonces ~seen ~after ~now ~read_at =
  let listed = List.filter_map (fun ((n, c) as k) -> incarnation n c (nonce_for nonces k)) seen in
  let keep =
    listed
    @ List.filter_map (fun e -> incarnation (str e.name) e.created `Null) after.lost
    @ List.filter_map (fun c -> if Holder_carry.covers c ~read_at then Some (Holder_carry.kept c) else None) carried
  in
  let claims = listing_claims mesh ~nonces in
  let change registry =
    let compared = listed_since registry (Some listed) ~read_at:(Some read_at) in
    let registry = List.fold_left (fun r c -> I.merge ?listed:compared ~formats r c ~now) registry claims in
    I.prune registry ~keep ~now
  in
  (listed, change)

type claim_input = { c_session : json; c_agent : string; c_id : string; c_source : string; c_evidence : string }

let among (e : I.entry) incarnations = List.exists (I.same_incarnation e.session) incarnations

let claim_change c ~live ~listed ~read_at ~fill_only ~now =
  let raw =
    `Assoc
      [
        ("session", c.c_session);
        ("agent", str c.c_agent);
        ("id", str c.c_id);
        ("source", str c.c_source);
        ("evidence", str c.c_evidence);
      ]
  in
  match I.claim_of_json ~formats raw with
  | None -> None
  | Some claim ->
      let session = claim.session in
      Some
        (fun (registry : I.registry) ->
          let listed_now = listed_since registry listed ~read_at in
          let others =
            List.filter
              (fun (e : I.entry) -> e.agent = c.c_agent && e.id = Some c.c_id && not (I.same_incarnation e.session session))
              registry.entries
          in
          match live with
          | Some live when List.exists (fun (e : I.entry) -> e.state = I.Active && among e live) others -> (registry, true)
          | _ ->
              if
                fill_only
                && List.exists
                     (fun (e : I.entry) -> e.id <> None && I.same_incarnation e.session session)
                     registry.entries
              then (registry, false)
              else
                let aside = match live with None -> [] | Some live -> List.filter (fun e -> not (among e live)) others in
                let kept = { registry with entries = List.filter (fun e -> not (List.memq e aside)) registry.entries } in
                let merged = I.merge ?listed:listed_now ~formats kept claim ~now in
                if merged = kept then (registry, false)
                else
                  (* _bounded: at most max_entries, unlisted incarnations first out, then the oldest *)
                  let all = aside @ merged.entries in
                  let excess = List.length all - I.max_entries in
                  let entries =
                    if excess <= 0 then all
                    else
                      let indexed = List.mapi (fun i e -> (i, e)) all in
                      let order (i, (e : I.entry)) =
                        let live = match listed_now with Some l -> among e l | None -> false in
                        (live, e.observed_at, i)
                      in
                      let dropped =
                        take excess (List.stable_sort (fun a b -> compare (order a) (order b)) indexed) |> List.map fst
                      in
                      List.filter_map (fun (i, e) -> if List.mem i dropped then None else Some e) indexed
                  in
                  ({ merged with entries }, false))

let claim_outcome c ~held (registry : I.registry) =
  if held then Some `Held
  else
    match I.incarnation_of_json c.c_session with
    | None -> None
    | Some session -> (
        match List.find_opt (fun (e : I.entry) -> I.same_incarnation e.session session) registry.entries with
        | Some e when e.id = Some c.c_id || e.id = None -> Some (if e.state = I.Active then `Active else `Contested)
        | _ -> None)

module Listed_memo = struct
  type t = (float * float * I.incarnation list) option

  let empty = None
  let fresh_seconds = 25.

  let keep t ~order ~read_at listed =
    match t with Some (o, _, _) when order < o -> t | _ -> Some (order, read_at, listed)

  let recent t ~monotonic_now =
    match t with
    | Some (o, read_at, listed) when monotonic_now -. o <= fresh_seconds -> Some (listed, read_at)
    | _ -> None
end

module Registry_update = struct
  type read = Missing | Read of { registry : I.registry; writable : bool; dropped : bool }

  let decode text =
    match Py.decode text with
    | None -> (I.empty, true, true)
    | Some raw -> (
        match Py.get raw "version" with
        | `Int v when v = 1 -> (
            match Py.get raw "entries" with
            | `List _ -> (fst (I.of_json ~formats raw), true, false)
            | _ -> (I.empty, true, true))
        | `Int v -> (I.empty, v < 1, false)
        | `Intlit s -> (I.empty, String.length s > 0 && s.[0] = '-', false)
        | _ -> (I.empty, true, true))

  type decision =
    | Keep of I.registry
    | Refuse_newer of I.registry
    | Write of { before : I.registry; after : I.registry }

  let decide read ~migrated change =
    let registry, writable, dropped, missing =
      match read with
      | Missing -> (migrated (), true, false, true)
      | Read { registry; writable; dropped } -> (registry, writable, dropped, false)
    in
    let changed = change registry in
    if not writable then Refuse_newer registry
    else if not (missing || dropped || changed <> registry) then Keep registry
    else Write { before = registry; after = changed }
end

(* -------------------------------------------------------------- store *)

module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  val read : t -> [ `Missing | `Unreadable | `Text of string ]
  val write_best_effort : t -> string -> bool
  val write_required : t -> string -> (unit, string) result
end

type host_answer = No_answer | Answered of { mesh : json list; seen : (json * json) list option; host : json }

module Make (S : STORE) = struct
  let text s = Yojson.Safe.pretty_to_string (state_to_json s)
  let locked t f = S.with_lock t f
  let current t = locked t (fun () -> load (S.read t))
  let current_checked t = locked t (fun () ->
      let source = S.read t in if readable_source source then Ok (load source) else Error `Unreadable)
  let restorable t ~usable registry = public ~usable registry (current t).lost

  let record t answer ~now =
    match answer with
    | No_answer -> (current t, false)
    | Answered { mesh; seen; host } ->
        locked t (fun () ->
            match S.read t with
            | `Unreadable -> (empty, false)
            | source ->
                let old = load source in
                let next = record old ~mesh ?seen ~now ~host () in
                (next, state_equal next old || S.write_best_effort t (text next)))

  let required t old next =
    if state_equal old next then Ok () else Result.map_error (fun e -> `Write_failed e) (S.write_required t (text next))

  let drop_lost t names ~required:req =
    locked t (fun () ->
        match S.read t with
        | source when not (readable_source source) -> Error (`Write_failed "restore storage unreadable")
        | source ->
        let old = load source in
        match drop_lost old names ~required:req with
        | Error `No_such_offer -> Error `No_such_offer
        | Ok next ->
            if req then required t old next
            else (
              if not (state_equal old next) then ignore (S.write_best_effort t (text next));
              Ok ()))

  let forget_live t name created =
    locked t (fun () ->
        match S.read t with
        | source when not (readable_source source) -> ()
        | source ->
        let old = load source in
        let next = forget_live old name created in
        if not (state_equal old next) then ignore (S.write_best_effort t (text next)))

  let rename_folder t ~old_name ~new_name =
    locked t (fun () ->
        match S.read t with
        | source when not (readable_source source) -> Error "restore storage unreadable"
        | source ->
        let old = load source in
        match rename_folder old ~old_name ~new_name with
        | None -> Ok ()
        | Some next -> Result.map_error (function `Write_failed e -> e) (required t old next))

  let transition t f =
    locked t (fun () ->
        match S.read t with
        | source when not (readable_source source) -> Error (`Write_failed "restore storage unreadable")
        | source ->
        let old = load source in
        match f old with
        | Error `No_such_offer -> Error `No_such_offer
        | Ok (next, offer) -> Result.map (fun () -> offer) (required t old next))

  let begin_restoring ?ordinary_resumed ?ordinary_reason ?artifacts_empty_confirmed t offer nonce =
    transition t (fun s -> Restore.begin_ ?ordinary_resumed ?ordinary_reason ?artifacts_empty_confirmed s offer nonce)
  let bind_restoring ?target_name t offer ~created = transition t (fun s -> Restore.bind ?target_name s offer ~created)
  let bind_restoring_target t offer target_name = transition t (fun s -> Restore.bind_target s offer target_name)
  let mark_restoring_sent t offer = transition t (fun s -> Restore.mark_sent s offer)
  let mark_restoring_org t offer state = transition t (fun s -> Restore.mark_org s offer state)

  let withdraw_restoring t offer =
    transition t (fun s -> Result.map (fun s -> (s, ())) (Restore.withdraw s offer))

  let rebind_offer t ~usable registry x ~original account revision =
    locked t (fun () ->
        match S.read t with
        | source when not (readable_source source) -> Error (`Write_failed "restore storage unreadable")
        | source ->
        let old = load source in
        match rebind_offer ~usable registry old x ~original account revision with
        | Error `Offer_changed -> Error `Offer_changed
        | Ok next -> required t old next)
end
