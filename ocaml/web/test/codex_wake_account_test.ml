(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Which Codex home the Codex queue wake uses for a session: the default
   account's, the declared alias's own folder, or none at all. *)

let item account =
  `Assoc
    [
      ("name", `String "s1");
      ( "meta",
        `Assoc
          ([ ("nonce", `String (String.make 32 'a')) ]
          @ match account with Some a -> [ ("account", a) ] | None -> []) );
    ]

let declared = function
  | "work" -> Some "/accounts/work/.codex"
  | "dotted" -> Some "/accounts/../other/.codex"
  | _ -> None

let env pairs k = List.assoc_opt k pairs

let show = function
  | Ok { Codex_wake.folder; codex_home } ->
      Printf.sprintf "ok %s %s" folder (Option.value codex_home ~default:"-")
  | Error `Unavailable -> "unavailable"
  | Error (`Refused reason) -> "refused: " ^ reason

let check name ~getenv account expected =
  Alcotest.(check string)
    name expected
    (show
       (Codex_wake.declared_home ~getenv ~account_home:(fun id -> Ok (declared id)) (item account)))

let test_default () =
  let plain = env [ ("HOME", "/home/u") ] in
  check "no account: $HOME/.codex, no CODEX_HOME" ~getenv:plain None
    "ok /home/u/.codex -";
  check "null account: the default" ~getenv:plain (Some `Null)
    "ok /home/u/.codex -";
  check "\"default\": the default" ~getenv:plain
    (Some (`String "default"))
    "ok /home/u/.codex -";
  let server = env [ ("HOME", "/home/u"); ("CODEX_HOME", "/srv/codex") ] in
  check "the server's CODEX_HOME is the default home, given to codex queue"
    ~getenv:server None "ok /srv/codex /srv/codex";
  let relative = env [ ("HOME", "/home/u"); ("CODEX_HOME", "codex") ] in
  check "a relative server CODEX_HOME is refused" ~getenv:relative None
    "refused: the default Codex home is not an absolute folder"

let test_alias () =
  let getenv = env [ ("HOME", "/home/u"); ("CODEX_HOME", "/srv/codex") ] in
  check "a declared alias: its own folder" ~getenv
    (Some (`String "work"))
    "ok /accounts/work/.codex /accounts/work/.codex";
  check "an undeclared alias: refused, never the default" ~getenv
    (Some (`String "ghost"))
    "refused: its account alias is not declared with a Codex folder";
  check "a declared folder that is not plain: refused" ~getenv
    (Some (`String "dotted"))
    "refused: its account alias is not declared with a Codex folder";
  check "a malformed account: refused" ~getenv
    (Some (`Int 3))
    "refused: its account is malformed"

let test_rollout_idle () =
  let file = Filename.temp_file "codex-wake-turn-" ".jsonl" in
  Fun.protect
    ~finally:(fun () -> Sys.remove file)
    (fun () ->
      let meta = {|{"type":"session_meta","payload":{"id":"thread"}}|} ^ "\n" in
      let event typ id =
        Printf.sprintf
          {|{"type":"event_msg","payload":{"type":"%s","turn_id":"%s"}}|}
          typ id
        ^ "\n"
      in
      let check_state label contents expected =
        Out_channel.with_open_bin file (fun channel -> output_string channel contents);
        Alcotest.(check bool) label expected (Codex_wake.rollout_idle file)
      in
      check_state "no record is no idle proof" "" false;
      check_state "new session before any turn is idle" meta true;
      check_state "informational event does not close an idle gate"
        (meta ^ {|{"type":"event_msg","payload":{"type":"token_count"}}|} ^ "\n")
        true;
      check_state "malformed event payload cannot leave the gate open"
        (meta ^ {|{"type":"event_msg","payload":null}|} ^ "\n") false;
      check_state "event without a type cannot leave the gate open"
        (meta ^ {|{"type":"event_msg","payload":{}}|} ^ "\n") false;
      check_state "top-level event without a type cannot leave the gate open"
        (meta ^ {|{"payload":{"type":"task_started","turn_id":"one"}}|} ^ "\n") false;
      check_state "non-string top-level type cannot leave the gate open"
        (meta ^ {|{"type":null,"payload":{"type":"task_started","turn_id":"one"}}|} ^ "\n") false;
      check_state "internal blank line cannot leave the gate open"
        (meta ^ "\n" ^ event "task_started" "one" ^ event "task_complete" "one") false;
      check_state "active turn withheld" (meta ^ event "task_started" "one") false;
      check_state "another turn's completion is not enough"
        (meta ^ event "task_started" "one" ^ event "task_complete" "other") false;
      check_state "matching completion releases the wake"
        (meta ^ event "task_started" "one" ^ event "task_complete" "one") true;
      check_state "later completion leaves an earlier turn active"
        (meta ^ event "task_started" "one" ^ event "task_started" "two"
        ^ event "task_complete" "two") false;
      check_state "both turns must finish"
        (meta ^ event "task_started" "one" ^ event "task_started" "two"
        ^ event "task_complete" "two" ^ event "task_complete" "one") true;
      check_state "duplicate start is uncertain"
        (meta ^ event "task_started" "one" ^ event "task_started" "one"
        ^ event "task_complete" "one") false;
      check_state "a later turn is active again"
        (meta ^ event "task_started" "one" ^ event "task_complete" "one"
        ^ event "task_started" "two") false;
      check_state "matching abort releases the wake"
        (meta ^ event "task_started" "one" ^ event "turn_aborted" "one") true;
      check_state "incomplete write withholds the wake"
        (meta ^ event "task_started" "one" ^ {|{"type":"event_msg"|}) false;
      check_state "malformed record withholds the wake"
        (meta ^ event "task_started" "one" ^ "{broken\n") false)

let () =
  Alcotest.run "codex_wake_account"
    [
      ( "declared home",
        [
          ("default account", `Quick, test_default);
          ("alias", `Quick, test_alias);
        ] );
      ("turn state", [ ("rollout idle", `Quick, test_rollout_idle) ]);
    ]
