(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Session_self_accounts.for_source on a scripted host: the session the agent's identity names is read again on
   the host's list; gone (or another incarnation) it is the 409 server.py answers, found it is the answer. The
   differential (tests/web-front-session-accounts.test.ts) cannot reach the 409: it needs the session replaced
   between the two reads of one request. *)

type json = Yojson.Safe.t

let listed : json ref = ref (`List [])

module Transport = struct
  let request ?timeout:_ body =
    match G7b_py.get_or_null body "op" with `String "list" -> Ok !listed | _ -> Ok (`Assoc [ ("ok", `Bool true) ])
end

module Host = G7b_host.Make (Transport)

let scratch () =
  let dir = Filename.temp_dir "self-accounts-" "" in
  Unix.chmod dir 0o700;
  dir

let rec remove path =
  match Sys.is_directory path with
  | true ->
      Array.iter (fun n -> remove (Filename.concat path n)) (Sys.readdir path);
      Sys.rmdir path
  | false -> Sys.remove path
  | exception Sys_error _ -> ()

let row name created =
  `Assoc
    [
      ("name", `String name); ("pid", `Int 7); ("cwd", `String "/w"); ("created", `Float created);
      ("activity", `Float created); ("attached", `Int 0);
      ("meta", `Assoc [ ("known_agent", `String "codex"); ("account", `String "work") ]);
    ]

let accounts =
  {
    Session_self_accounts.declared_accounts = (fun () -> ());
    cache = (fun () -> Front_config.accounts_unread);
    native_profile_mode = (fun () -> false);
  }

let status = function
  | Ok { G7b_body.status; _ } -> (status, "")
  | Error e -> (
      match e with
      | G7b_error.Http h -> (G7b_error.code h.status, G7b_error.text_of h)
      | other -> (0, G7b_error.message other))

let replaced () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match
      Session_request_db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir)
        (Session_request_db.file conf_dir)
    with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  Fun.protect ~finally:(fun () -> Session_request_db.close store) @@ fun () ->
  let t =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Host)
      ~conf_dir ~store ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING))
  in
  let source = `Assoc [ ("id", `String "a1"); ("created", `Float 5.); ("agent", `String "codex") ] in
  let check name expected =
    Alcotest.(check (pair int string)) name expected (status (Session_self_accounts.for_source t accounts ~source))
  in
  listed := `List [];
  check "gone" (409, "Requesting session replaced");
  listed := `List [ row "a1" 6. ];
  check "another incarnation" (409, "Requesting session replaced");
  listed := `List [ row "a2" 5. ];
  check "another name" (409, "Requesting session replaced");
  listed := `List [ row "a2" 5.; row "a1" 5. ];
  check "listed" (200, "")

let () = Alcotest.run "session_self_accounts" [ ("409", [ Alcotest.test_case "the session replaced" `Quick replaced ]) ]
