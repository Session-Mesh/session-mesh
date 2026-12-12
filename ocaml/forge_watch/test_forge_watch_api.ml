(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Api = Mesh_forge_watch_api

let id = String.make 32 'a'

let grant_ids () =
  List.iter
    (fun (expected, value) ->
      Alcotest.(check bool) (Printf.sprintf "%S" value) expected (Api.valid_grant_id value))
    [
      (true, id);
      (true, "0123456789abcdef0123456789abcdef");
      (false, "");
      (false, String.make 31 'a');
      (false, String.make 33 'a');
      (false, String.make 64 'a');
      (false, String.make 32 'A');
      (false, String.make 32 'g');
    ]

let refusals () =
  List.iter
    (fun (refusal, status, code) ->
      Alcotest.(check int) code status (Api.refusal_status refusal);
      Alcotest.(check string) code code (Api.refusal_code refusal);
      Alcotest.(check bool) (code ^ " read back") true
        (Api.refusal_of ~status ~code = Some refusal))
    [
      (Api.Invalid_request, 400, "invalid_request");
      (Api.Refused, 403, "refused");
      (Api.Forge_unconfigured, 409, "forge_unconfigured");
      (Api.Limit, 409, "limit");
    ];
  Alcotest.(check bool) "a code under another status" true
    (Api.refusal_of ~status:409 ~code:"refused" = None);
  Alcotest.(check bool) "an unknown code" true
    (Api.refusal_of ~status:403 ~code:"denied" = None)

let pending () =
  Alcotest.(check (option string)) "round trip" (Some id) (Api.pending_id (Api.pending id));
  Alcotest.(check (option string)) "invalid id" None
    (Api.pending_id (Api.pending "../x"));
  Alcotest.(check (option string)) "extra field" None
    (Api.pending_id
       (`Assoc [ ("pending", `Assoc [ ("id", `String id) ]); ("ok", `Bool true) ]));
  Alcotest.(check int) "status" 202 Api.pending_status

let () =
  Alcotest.run "forge_watch_api"
    [
      ( "wire",
        [
          Alcotest.test_case "grant ids" `Quick grant_ids;
          Alcotest.test_case "refusals" `Quick refusals;
          Alcotest.test_case "pending" `Quick pending;
        ] );
    ]
