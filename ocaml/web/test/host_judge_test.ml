(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Two ports of server.host's judgement of a reply: Host_request (the project
   routes) and Pty_client (the typed client). Until the first calls the
   second, they must agree on every reply. *)

let replies =
  [
    {|[]|};
    {|{"ok": true}|};
    {|{"error": "invalid request"}|};
    {|{"error": "a", "error": "b"}|};
    {|{"error": "", "ok": true}|};
    {|{"error": null}|};
    {|{"error": 0}|};
    {|{"error": 0.0}|};
    {|{"error": false}|};
    {|{"error": []}|};
    {|{"error": {}}|};
    {|{"error": 1}|};
    {|{"error": true}|};
    {|{"error": [0]}|};
    {|{"error": {"a": 1}}|};
    {|"error"|};
    {|null|};
  ]

let host_request text =
  match Host_request.judge (Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits text |> Result.get_ok) with
  | Host_request.Reply r -> "reply " ^ Yojson.Safe.to_string r
  | Host_request.Refused t -> "refused " ^ t
  | Host_request.Refused_not_text -> "not text"
  | Host_request.Unreachable -> "unreachable"

let pty_client text =
  match Pty_client.judge (Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits text |> Result.get_ok) with
  | Ok r -> "reply " ^ Yojson.Safe.to_string r
  | Error (Pty_error.Refused t) -> "refused " ^ t
  | Error Pty_error.Refused_not_text -> "not text"
  | Error (Pty_error.Transport _ | Pty_error.Unexpected_reply _) -> "other"

let () =
  Alcotest.run "host_judge"
    [
      ( "agreement",
        List.map
          (fun text ->
            Alcotest.test_case text `Quick (fun () ->
                Alcotest.(check string) text (host_request text) (pty_client text)))
          replies );
    ]
