(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_connector_registry

let digest = String.make 64 'a'
let alternate = String.make 64 'b'
let name = "org.example.forge"
let read = "org.example.forge.read"
let mutate = "org.example.forge.publish"
let binding = { subject = "session-1"; project = "project-1"; resource = "repo-1" }

let fields =
  [
    ("manifestVersion", `Int 1);
    ("id", `String name);
    ("version", `String "1.2.3");
    ( "actions",
      `List
        [
          `Assoc [ ("id", `String read); ("effect", `String "read") ];
          `Assoc [ ("id", `String mutate); ("effect", `String "mutation") ];
        ] );
  ]

let runtime = { id = name; version = "1.2.3"; digest; actions = [ mutate; read ] }
let ok = function Ok value -> value | Error _ -> Alcotest.fail "expected success"

let refused name expected = function
  | Error actual when actual = expected -> ()
  | _ -> Alcotest.fail name

let registered () = register empty (ok (manifest ~digest (`Assoc fields))) |> ok
let active () = activate (registered ()) runtime |> ok

let manifest_shape () =
  List.iter
    (fun input -> refused "invalid manifest accepted" Invalid_manifest (manifest ~digest input))
    [
      `Assoc (("id", `String name) :: fields);
      `Assoc (("credential", `String "secret") :: fields);
      `Assoc (("manifestVersion", `Int 2) :: List.remove_assoc "manifestVersion" fields);
      `Assoc
        (("actions", `List [ `Assoc [ ("id", `String "core.write"); ("effect", `String "read") ] ])
         :: List.remove_assoc "actions" fields);
      `Assoc
        (("actions",
          `List
            [
              `Assoc [ ("id", `String read); ("effect", `String "read") ];
              `Assoc [ ("id", `String read); ("effect", `String "mutation") ];
            ])
         :: List.remove_assoc "actions" fields);
    ];
  refused "short digest accepted" Invalid_manifest (manifest ~digest:"abc" (`Assoc fields));
  let duplicate = ok (manifest ~digest (`Assoc fields)) in
  refused "duplicate digest accepted" Bundle_exists (register (registered ()) duplicate)

let handshake () =
  let state = registered () in
  List.iter
    (fun runtime -> refused "runtime widened or changed registration" Runtime_mismatch (activate state runtime))
    [
      { runtime with id = "org.example.other" };
      { runtime with version = "1.2.4" };
      { runtime with actions = [ read ] };
      { runtime with actions = [ read; mutate; "core.write" ] };
      { runtime with actions = [ read; read; mutate ] };
    ];
  refused "wrong digest activated" Unknown_bundle (activate state { runtime with digest = alternate });
  ignore (activate state runtime |> ok);
  refused "active bundle restarted silently" Already_active (activate (active ()) runtime)

let scoped_grants () =
  let state = active () in
  refused "activation granted access" Denied (authorize state ~digest ~action:read binding);
  refused "inactive grant accepted" Not_active (grant (registered ()) ~digest ~action:read binding);
  let state = grant state ~digest ~action:read binding |> ok in
  refused "duplicate grant accepted" Grant_exists (grant state ~digest ~action:read binding);
  Alcotest.(check bool) "declared read" true ((authorize state ~digest ~action:read binding |> ok).action_effect = Read);
  List.iter
    (fun other -> refused "another scope was admitted" Denied (authorize state ~digest ~action:read other))
    [
      { binding with subject = "session-2" };
      { binding with project = "project-2" };
      { binding with resource = "repo-2" };
    ];
  refused "another effect was admitted" Denied (authorize state ~digest ~action:mutate binding);
  refused "unknown action granted" Unknown_action (grant state ~digest ~action:"core.write" binding);
  refused "wildcard scope granted" Invalid_grant (grant state ~digest ~action:read { binding with resource = "*" });
  let state = revoke state ~digest ~action:read binding |> ok in
  refused "revoked grant still works" Denied (authorize state ~digest ~action:read binding)

let lifecycle () =
  let state = grant (active ()) ~digest ~action:read binding |> ok in
  let next = ok (manifest ~digest:alternate (`Assoc fields)) in
  let state = register state next |> ok in
  refused "two versions active" Already_active (activate state { runtime with digest = alternate });
  let state = deactivate state ~digest |> ok in
  let upgraded = activate state { runtime with digest = alternate } |> ok in
  refused "new archive inherited permission" Denied (authorize upgraded ~digest:alternate ~action:read binding);
  refused "disabled bundle still grants access" Not_active (authorize state ~digest ~action:read binding);
  let state = activate state runtime |> ok in
  refused "reactivated bundle retained grants" Denied (authorize state ~digest ~action:read binding);
  Alcotest.(check int) "two registered digests" 2 (List.length (entries state))

let () =
  Alcotest.run "connector registry"
    [
      ( "policy",
        [
          Alcotest.test_case "closed manifest" `Quick manifest_shape;
          Alcotest.test_case "runtime attestation" `Quick handshake;
          Alcotest.test_case "exact grants" `Quick scoped_grants;
          Alcotest.test_case "digest and lifecycle isolation" `Quick lifecycle;
        ] );
    ]
