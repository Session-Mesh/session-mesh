(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_connector_host

let id = "org.example.watch"
let action = id ^ ".read"
let write = id ^ ".mutate"
let digest = String.make 64 'a'
let binding = { Policy.subject = "session:incarnation"; project = "p"; resource = "r" }
let runtime = { Policy.id; version = "1"; digest; actions = [ action; write ] }
let op read = read ~digest ~action binding

let ok = function Ok x -> x | Error _ -> Alcotest.fail "expected success"

let refusal reason = function
  | Error e when e = reason -> ()
  | _ -> Alcotest.fail "expected a specific refusal"

let manifest =
  let declare id effect_name = `Assoc [ ("id", `String id); ("effect", `String effect_name) ] in
  `Assoc
    [
      ("id", `String id);
      ("version", `String "1");
      ("manifestVersion", `Int 1);
      ("actions", `List [ declare action "read"; declare write "mutation" ]);
    ]

let installed () =
  let t = create () in
  Policy.manifest ~digest manifest |> ok |> register t |> ok;
  t

let dispatch () =
  let t = installed () in
  refusal (Policy Runtime_mismatch) (activate t { runtime with actions = [ action ] });
  ok (activate t runtime);
  let calls = ref 0 in
  let execute x = incr calls; Ok x in
  refusal Read_only (grant_read t ~digest ~action:write binding execute);
  refusal (Policy Denied) (op (read t) `Null);
  ok (op (grant_read t) execute);
  Alcotest.(check string) "echo" "1" (ok (op (read t) (`Int 1)) |> Yojson.Safe.to_string);
  List.iter
    (fun other -> refusal (Policy Denied) (read t ~digest ~action other `Null))
    [ { binding with resource = "other" }; { binding with subject = "new:incarnation" };
      { binding with project = "other" } ];
  Alcotest.(check int) "denied reads reach no executor" 1 !calls;
  let restarted = installed () in
  ok (activate restarted runtime);
  refusal (Policy Denied) (op (read restarted) `Null);
  ok (deactivate t ~digest);
  refusal (Policy Not_active) (op (read t) `Null)

let regrant () =
  let t = installed () in
  ok (activate t runtime);
  ok (op (grant_read t) (fun _ ->
      ok (op (revoke t));
      ok (op (grant_read t) (fun _ -> failwith "fixture secret"));
      Ok (`String "old grant")));
  refusal (Policy Denied) (op (read t) `Null);
  refusal Execution_failed (op (read t) `Null)

let process_exchange () =
  Eio_main.run (fun env ->
      let executable =
        if Filename.is_relative Sys.executable_name then
          Filename.concat (Sys.getcwd ()) Sys.executable_name
        else Sys.executable_name
      in
      let t = create () in
      let sha256 =
        In_channel.with_open_bin executable In_channel.input_all
        |> Digestif.SHA256.digest_string |> Digestif.SHA256.to_hex
      in
      if Process.pin ~path:executable ~sha256:digest <> Error () then
        Alcotest.fail "accepted wrong executable digest";
      let binding_digest =
        `List [ `String "mesh-connector-local-v1"; `String sha256; manifest ]
        |> Yojson.Safe.to_string |> Digestif.SHA256.digest_string |> Digestif.SHA256.to_hex
      in
      refusal (Policy Invalid_manifest)
        (install_local t ~path:executable ~sha256:digest ~digest:binding_digest manifest);
      let installation =
        ok (install_local t ~path:executable ~sha256 ~digest:binding_digest manifest)
      in
      let executable = ok (Process.pin ~path:executable ~sha256) in
      let clock = Eio.Stdenv.clock env and manager = Eio.Stdenv.process_mgr env in
      let exchange =
        Process.exchange ~clock ~manager executable ~timeout:2.
      in
      let op f = f ~digest:(installation_digest installation) ~action binding in
      ok (activate_local t ~clock ~manager ~timeout:2. installation);
      ok (op (grant_read t) exchange);
      Alcotest.(check string) "child output" "\"read\""
        (op (read t) (`String "read") |> ok |> Yojson.Safe.to_string);
      List.iter
        (fun input ->
          if exchange input <> Error () then Alcotest.fail "invalid response accepted")
        [ `String "invalid"; `String "large" ];
      ok (op (revoke t));
      refusal (Policy Denied) (op (read t) `Null))

let () =
  if Array.length (Unix.environment ()) = 0 then (
    match read_line () with
    | "{\"op\":\"describe\",\"protocol\":1}" ->
        print_endline {|{"protocol":1,"id":"org.example.watch","version":"1","actions":["org.example.watch.read","org.example.watch.mutate"]}|}
    | "\"invalid\"" -> print_endline "invalid JSON"
    | "\"large\"" -> print_endline (String.make (300 * 1024) 'a')
    | line -> print_endline line)
  else
    Alcotest.run "Connector host"
      [
        ( "dispatch",
          [
            Alcotest.test_case "exact scope and activation" `Quick dispatch;
            Alcotest.test_case "revoke and regrant during dispatch" `Quick regrant;
            Alcotest.test_case "bounded process exchange" `Quick process_exchange;
          ] );
      ]
