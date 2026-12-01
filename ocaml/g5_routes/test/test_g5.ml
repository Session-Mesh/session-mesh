(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Yojson.Safe
open G5_vectors

let ran_of case =
  match Util.member "ran" case with
  | `List [ `Int code; `String out ] -> Some (code, out)
  | _ -> None

(* ---- envelope ---- *)
let envelope () =
  List.iteri
    (fun i (c, e) ->
      let got =
        match
          G5_accounts_route.check_named (str "op" c)
            ~exit_code:(int_of "exit" c) (str "out" c)
        with
        | None -> `Null
        | Some (`Assoc r) ->
            `List [ List.assoc "http_status" r; List.assoc "ok" r ]
        | Some _ -> `Null
      in
      expect ~name:"envelope" ~case:i got e)
    (load "envelope.json")

(* ---- the account routes ---- *)
let accounts () =
  List.iteri
    (fun i (c, e) ->
      let r = Util.member "request" c in
      let origin = str_opt "origin" r in
      let op = Option.get (G5_accounts_route.Op.of_path (str "op" c)) in
      let body = str "body" r in
      let body =
        if String.length body > 16385 then String.sub body 0 16385 else body
      in
      let request =
        {
          G5_accounts_route.meth =
            (if str "method" r = "POST" then Post else Get);
          has_authorization = Util.member "authorization" r <> `Null;
          has_owner_cookie = bool_d "cookie" true r;
          origin_ok =
            (match origin with
            | None | Some "" -> true
            | Some o -> String.lowercase_ascii o = "http://h.test");
          sec_fetch_site = str_opt "sec_fetch_site" r;
          has_query = bool_d "query" false r;
          content_type = str_opt "content_type" r;
          body;
          op;
        }
      in
      let seen = ref [] in
      let pending = ref (int_of "pending" c) in
      let env =
        {
          G5_accounts_route.run =
            (fun inv ->
              seen :=
                `List
                  [
                    `String
                      (match inv with
                      | G5_accounts_route.Invocation.Accounts _ -> "accounts"
                      | _ -> "other");
                    `String (G5_accounts_route.Invocation.operation inv);
                    `String (G5_accounts_route.Invocation.stdin inv);
                  ]
                :: !seen;
              ran_of c);
          qualify = (if bool_d "qualify" false c then Some List.rev else None);
          pending;
        }
      in
      let reply = G5_accounts_route.handle env request in
      let got =
        `Assoc
          [
            ("reply", norm_reply reply);
            ("pending", `Int !pending);
            ("ran", `List (List.rev !seen));
          ]
      in
      expect ~name:"accounts" ~case:i got e)
    (load "accounts.json")

(* ---- managed launch and provision capabilities ---- *)
let managed () =
  List.iteri
    (fun i (c, e) ->
      let pending = ref (int_of "pending" c) in
      let run _ = ran_of c in
      let got =
        match str "kind" c with
        | "capabilities" ->
            let r = G5_accounts_route.provision_capabilities ~pending ~run in
            `Assoc
              [
                ("backends", `List (List.map (fun s -> `String s) r.backends));
                ("profiles", `List r.profiles);
              ]
        | _ -> (
            match
              G5_accounts_route.Invocation.managed_ref (Util.member "ref" c)
            with
            | None ->
                `Assoc
                  [
                    ( "refused",
                      `String G5_accounts_route.managed_profile_refused );
                  ]
            | Some reference -> (
                match
                  G5_accounts_route.managed_launch_context ~pending ~run
                    reference
                with
                | Error `Refused ->
                    `Assoc
                      [
                        ( "refused",
                          `String G5_accounts_route.managed_profile_refused );
                      ]
                | Ok m ->
                    let folder (f : G5_ids.Folder.t) = `String (f :> string) in
                    `Assoc
                      [
                        ( "ok",
                          `Assoc
                            [
                              ("backend", `String "codex");
                              ("id", `String (reference.id :> string));
                              ( "context_revision",
                                `String (reference.context_revision :> string)
                              );
                              ( "roots",
                                `Assoc
                                  (List.map
                                     (fun (k, f) -> (k, folder f))
                                     m.roots) );
                              ("executable", folder m.executable);
                              ( "env",
                                `Assoc
                                  (List.map
                                     (fun (k, v) -> (k, `String v))
                                     m.env) );
                              ( "unset",
                                `List (List.map (fun s -> `String s) m.unset) );
                            ] );
                      ]))
      in
      expect ~name:"managed" ~case:i got e)
    (load "managed.json")

(* ---- elevation and the launch routes ---- *)
let split_ws s = List.filter (fun x -> x <> "") (String.split_on_char ' ' s)

let config () =
  let n = ref 0 in
  List.iter
    (fun (script, expected) ->
      let el = G5_config_route.Elevation.create () in
      let nonce = ref 0 in
      let known =
        List.map Util.to_string (Util.to_list (Util.member "known" script))
      in
      let rules =
        {
          G5_config_route.known_agents = known;
          parse_options =
            (fun ~kind:_ v ->
              match v with
              | `Null -> Ok []
              | `String s ->
                  if
                    String.length s >= 3
                    &&
                    let rec has i =
                      i + 3 <= String.length s
                      && (String.sub s i 3 = "BAD" || has (i + 1))
                    in
                    has 0
                  then Error (G5_http.exn 400 ~text:"stub bad options")
                  else Ok (split_ws s)
              | _ -> Error (G5_http.exn 400 ~text:"Options must be a string"));
          refusal =
            (fun ~kind:_ tokens ->
              if List.mem "--yolo" tokens then Some "--yolo" else None);
        }
      in
      List.iter2
        (fun step expected ->
          incr n;
          let times =
            ref (List.map Util.to_number (Util.to_list (Util.member "t" step)))
          in
          let now () =
            match !times with
            | [ x ] -> x
            | x :: rest ->
                times := rest;
                x
            | [] -> 0.
          in
          let owner =
            Option.value (str_opt "owner_value" step) ~default:"owner-A"
          in
          let binding = G5_config_route.Binding.of_cookie_value owner in
          let cookie = str_opt "elev_cookie" step in
          let body_s = str "body" step in
          let br =
            {
              G5_config_route.has_query = bool_d "query" false step;
              content_type = str_opt "content_type" step;
              content_length =
                (if bool_d "content_length" false step then
                   Some (String.length body_s)
                 else None);
              read =
                (fun ~limit ->
                  if String.length body_s > limit then String.sub body_s 0 limit
                  else body_s);
            }
          in
          let owner_ok () =
            G5_config_route.Owner.admit
              ~has_authorization:(Util.member "authorization" step <> `Null)
              ~has_cookie:(bool_d "cookie" true step)
          in
          let trace = ref [] in
          let outcome entry =
            trace := entry :: !trace;
            let stub = Util.member "stub" step in
            match str "kind" stub with
            | "conflict" ->
                Error
                  (G5_config_route.Conflict
                     { code = str "code" stub; message = str "message" stub })
            | "invalid" -> Error (G5_config_route.Invalid (str "message" stub))
            | "oserror" ->
                Error (G5_config_route.Unwritable (str "message" stub))
            | _ -> Ok ()
          in
          let launch_revision = str_opt "launch_revision" step in
          let opt_str = function Some s -> `String s | None -> `Null in
          let deps =
            {
              G5_config_route.lock = (fun f -> f ());
              elevation =
                (fun () ->
                  G5_config_route.Elevation.require el ~now:(now ()) ~binding
                    ~cookie);
              body =
                (fun ~limit -> G5_config_route.bounded_json_object br ~limit);
              write_launch =
                (fun ~revision ~enabled_agents ~workspace_roots ->
                  outcome
                    (`List
                       [
                         `String "write_update";
                         enabled_agents;
                         workspace_roots;
                         `String revision;
                         opt_str launch_revision;
                       ]));
              write_runner =
                (fun changes ->
                  match
                    outcome (`List [ `String "write_runner_settings"; changes ])
                  with
                  | Ok () -> Ok (`Assoc [ ("written", changes) ])
                  | Error e -> Error e);
              runner_projection = (fun v -> `Assoc [ ("stub_runner", v) ]);
              launch_projection =
                (fun () -> `Assoc [ ("stub", `String "launch") ]);
              launch_revision = (fun () -> launch_revision);
              options_revision =
                (fun () ->
                  Option.value (str_opt "options_revision" step) ~default:"");
              write_options =
                (fun ~revision ~changes ->
                  outcome
                    (`List
                       [
                         `String "write_agent_options";
                         `Assoc
                           (List.map
                              (fun (k, t) ->
                                (k, `List (List.map (fun s -> `String s) t)))
                              changes);
                         opt_str revision;
                       ]));
            }
          in
          let got =
            match str "action" step with
            | "left" ->
                `Assoc
                  [
                    ( "left",
                      `Int
                        (G5_config_route.Elevation.seconds_left el ~now:(now ())
                           ~binding ~cookie) );
                  ]
            | action ->
                let reply =
                  match owner_ok () with
                  | Error r -> r
                  | Ok owner -> (
                      match action with
                      | "elevate" -> (
                          match
                            G5_config_route.bounded_json_object br
                              ~limit:G5_config_route.elevation_body_max
                          with
                          | Error r -> r
                          | Ok body ->
                              G5_config_route.Elevation.elevate el owner
                                ~now:(now ()) ~binding ~secret:"sekret-token"
                                ~new_nonce:(fun () ->
                                  incr nonce;
                                  Printf.sprintf "nonce-%d" !nonce)
                                ~https:false ~body)
                      | "revoke" -> (
                          match
                            G5_config_route.bounded_json_object br
                              ~limit:G5_config_route.elevation_body_max
                          with
                          | Error r -> r
                          | Ok body ->
                              G5_config_route.Elevation.revoke el owner ~cookie
                                ~body)
                      | "launch" -> G5_config_route.launch deps owner
                      | _ -> G5_config_route.launch_options deps rules owner)
                in
                `Assoc
                  [
                    ("reply", norm_reply reply);
                    ("trace", `List (List.rev !trace));
                  ]
          in
          expect ~name:"config" ~case:!n got expected)
        (Util.to_list (Util.member "steps" script))
        (Util.to_list expected))
    (let v = from_file "vectors/config.json" in
     List.combine
       Util.(member "cases" v |> to_list)
       Util.(member "expected" v |> to_list))

(* ---- alias helpers ---- *)
let alias_of j =
  match G5_aliases.Alias.of_tree j with
  | Ok a -> a
  | Error e -> failwith ("vector alias: " ^ e)

let strs l = `List (List.map (fun s -> `String s) l)
let list_of k c = Util.to_list (Util.member k c)

let ctx_json (c : G5_aliases.Launch_context.t) : t =
  let folders l =
    `Assoc
      (List.map
         (fun (k, (f : G5_ids.Folder.t)) -> (k, `String (f :> string)))
         l)
  in
  `Assoc
    [
      ("backend", `String (G5_ids.Backend.to_string c.backend));
      ("id", `String c.id);
      ("label", `String c.label);
      ("env", folders c.env);
      ("unset", strs c.unset);
      ("roots", folders c.roots);
      ("registry_revision", `String (c.registry_revision :> string));
      ("context_revision", `String (c.context_revision :> string));
    ]

let aliases () =
  List.iteri
    (fun i (c, e) ->
      let got =
        match str "fn" c with
        | "valid_account" -> (
            match G5_aliases.Alias.of_tree (Util.member "value" c) with
            | Ok _ -> `Assoc [ ("ok", `Bool true) ]
            | Error m -> `Assoc [ ("error", `String m) ])
        | "launch_profiles" -> (
            let accounts = List.map alias_of (list_of "accounts" c) in
            match
              G5_aliases.Launch_profile.list_of_tree ~accounts
                (Util.member "profiles" c)
            with
            | Ok _ -> `Assoc [ ("ok", `Bool true) ]
            | Error m -> `Assoc [ ("error", `String m) ])
        | "protected" ->
            let known = List.map Util.to_string (list_of "known" c) in
            let accounts = List.map alias_of (list_of "accounts" c) in
            let profile_roots =
              List.filter_map
                (function `String s -> G5_ids.Folder.of_string s | _ -> None)
                (list_of "roots" c)
            in
            strs (G5_aliases.merge_protected ~known ~accounts ~profile_roots)
        | "projection" ->
            let accounts = List.map alias_of (list_of "accounts" c) in
            let launch_profiles =
              match Util.member "launch_profiles" c with
              | `Null -> None
              | l ->
                  Some
                    (List.map
                       (fun p ->
                         {
                           G5_aliases.Launch_profile.backend =
                             Option.get
                               (G5_ids.Backend.of_string (str "backend" p));
                           id =
                             Option.get
                               (G5_ids.Profile_id.of_string (str "id" p));
                           label = str "label" p;
                         })
                       (Util.to_list l))
            in
            G5_aliases.projection { accounts; launch_profiles }
        | "label" ->
            let accounts = List.map alias_of (list_of "accounts" c) in
            `String
              (G5_aliases.label
                 { accounts; launch_profiles = None }
                 ~account:(str "account" c) ~backend:(str_opt "backend" c))
        | "folder" -> (
            let accounts = List.map alias_of (list_of "accounts" c) in
            match
              G5_aliases.account_folder
                { accounts; launch_profiles = None }
                ~account:(str "account" c) ~kind:(str "kind" c)
            with
            | Some f -> `String (f :> string)
            | None -> `Null)
        | "session_account" -> (
            match G5_aliases.session_account (Util.member "session" c) with
            | Some a -> `String (a :> string)
            | None -> `Null)
        | "with_account" ->
            let env =
              match Util.member "environment" c with
              | `Assoc l -> List.map (fun (k, v) -> (k, Util.to_string v)) l
              | _ -> []
            in
            `String (G5_aliases.with_account (str "command" c) env)
        | "environment" -> (
            let declared = List.map alias_of (list_of "accounts" c) in
            match
              G5_aliases.account_environment ~declared
                ~prepare:(fun _ ->
                  match Util.member "prepare" c with
                  | `Null -> None
                  | t -> Some t)
                ~account:(str_opt "account" c) ~agent:(str "agent" c)
            with
            | Ok env ->
                `Assoc
                  [
                    ( "ok",
                      `Assoc
                        (List.map
                           (fun (k, (f : G5_ids.Folder.t)) ->
                             (k, `String (f :> string)))
                           env) );
                  ]
            | Error r -> `Assoc [ ("refused", `String r.text) ])
        | "launch_context" -> (
            let answer = Util.member "answer" c in
            let fetch ~backend:_ ~account:_ ~expected_revision:_ =
              if bool_d "unavailable" false answer then
                G5_aliases.Unavailable (str_opt "code" answer)
              else G5_aliases.Answered (Util.member "context" answer)
            in
            match
              G5_aliases.profile_launch_context
                ~native:(bool_d "native" false c) ~account:(str_opt "account" c)
                ~agent:(str "agent" c) ~expected_revision:(str_opt "expected" c)
                ~fetch
            with
            | Ok None -> `Assoc [ ("ok", `Null) ]
            | Ok (Some ctx) -> `Assoc [ ("ok", ctx_json ctx) ]
            | Error r ->
                `Assoc [ ("status", `Int r.status); ("text", `String r.text) ])
        | "carry" -> (
            let answer = Util.member "answer" c in
            if bool_d "unavailable" false answer then
              `Assoc
                [
                  ( "code",
                    `String
                      (G5_aliases.carry_error_code (str_opt "code" answer)) );
                ]
            else
              let request =
                match Util.member "request" c with `Assoc l -> l | _ -> []
              in
              match
                G5_aliases.carry_native_id ~request (Util.member "value" answer)
              with
              | Ok id -> `Assoc [ ("ok", `String id) ]
              | Error () -> `Assoc [ ("code", `String "transfer_uncertain") ])
        | other -> failwith other
      in
      expect ~name:"aliases" ~case:i got e)
    (load "aliases.json")

(* ---- the configuration report ---- *)
let view () =
  List.iteri
    (fun i (c, e) ->
      let got =
        match str "fn" c with
        | "host_kind" ->
            `String
              (G5_config_view.host_kind_name
                 (G5_config_view.host_kind (str "exe" c)))
        | "host" ->
            let answer = Util.member "answer" c in
            let a =
              match str "kind" answer with
              | "not_reached" -> G5_config_view.Not_reached
              | "bad_reply" -> Bad_reply
              | "failed" -> Failed
              | _ -> Listed (Util.member "value" answer)
            in
            G5_config_view.host_report ~identity:(str_opt "identity" c)
              ~executable:(str_opt "exe" c) a
        | "launch" ->
            let options =
              match Util.member "options" c with
              | `Assoc l ->
                  List.map
                    (fun (k, v) ->
                      (k, List.map Util.to_string (Util.to_list v)))
                    l
              | _ -> []
            in
            G5_config_view.launch_projection
              {
                configured = bool_d "configured" false c;
                workspace_roots = List.map Util.to_string (list_of "roots" c);
                enabled_agents = List.map Util.to_string (list_of "enabled" c);
                known_agents = List.map Util.to_string (list_of "known" c);
                revision = str_opt "revision" c;
                max_roots = 16;
                max_path = 1024;
                defaults = Util.member "defaults" c;
                agent_options = options;
                options_revision = str "options_revision" c;
                options_error = str_opt "options_error" c;
              }
        | "runner" ->
            (* no bound in the case: Python's own constants *)
            let bounds k c =
              match Util.member k c with
              | `Null when k = "max_length" -> G5_config_view.runner_max_length
              | `Null -> G5_config_view.runner_max_entries
              | v ->
                  List.map
                    (fun (key, n) -> (key, Util.to_int n))
                    (Util.to_assoc v)
            in
            let usable = List.map Util.to_string (list_of "usable" c) in
            G5_config_view.runner_settings_projection
              ~values:(Util.member "values" c)
              ~usable_recent_folders:(fun _ -> usable)
              ~max_length:(bounds "max_length" c)
              ~max_entries:(bounds "max_entries" c)
        | "finish" ->
            let prov = Util.member "provisioning" c in
            let provisioning =
              {
                G5_accounts_route.backends =
                  List.map Util.to_string
                    (Util.to_list (Util.member "backends" prov));
                profiles = Util.to_list (Util.member "profiles" prov);
              }
            in
            let file =
              match str "file" c with
              | "ok" -> `Ok
              | "refused" -> `Refused
              | _ -> `Absent
            in
            let accounts_available =
              G5_config_view.accounts_available ~file
                ~native:(bool_d "native" false c)
            in
            let tree =
              G5_config_view.finish ~report:(Util.member "report" c)
                ~accounts:(Util.member "accounts" c) ~accounts_available
                ~provisioning ~elevation_left:(int_of "left" c)
            in
            norm_reply { (G5_http.json tree) with status = 200 }
        | other -> failwith other
      in
      expect ~name:"view" ~case:i got e)
    (load "view.json")

let () =
  envelope ();
  accounts ();
  managed ();
  config ();
  aliases ();
  view ();
  finish "g5 vectors"
