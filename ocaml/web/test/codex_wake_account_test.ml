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
  | Error reason -> "refused: " ^ reason

let check name ~getenv account expected =
  Alcotest.(check string)
    name expected
    (show
       (Codex_wake.declared_home ~getenv ~account_home:declared (item account)))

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

let () =
  Alcotest.run "codex_wake_account"
    [
      ( "declared home",
        [
          ("default account", `Quick, test_default);
          ("alias", `Quick, test_alias);
        ] );
    ]
