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

let session_info () =
  let module Info = Session_info in
  let row ?tooltip label url = Info.{ label; url; account = None; tooltip; revoke = None; resume = None; automatic = false; not_watching_yet = false; limit_reached = false; restart_pending = false } in
  let first = row "Guide" "https://docs.example.test/guide" in
  let second = row ~tooltip:"<plain>" "Reference" "https://docs.example.test/reference" in
  let invalid =
    List.map (row "Invalid")
      [ "//docs.example.test/"; "http://docs.example.test/";
        "https://person@docs.example.test/"; "https://docs.example.test:443/";
        "https://docs.example.test/a?token=secret"; "https://docs.example.test/#key";
        "https://docs.example.test/a/%2e%2e/b"; "https://docs.example.test/\n";
        "https://docs.example.test/%0a" ]
  in
  let allowed = ref true in
  let providers =
    Info.register
      (Info.register Info.empty (fun identity ->
           Alcotest.(check string) "provider receives exact identity" "session" identity;
           allowed := false;
           fun current ->
             Alcotest.(check string) "publication receives the revalidated facts" "current session" current;
             second :: first :: row ~tooltip:"\n" first.label first.url :: invalid))
      (fun _ -> fun _ -> if !allowed then [ row "stale" "https://docs.example.test/stale" ] else [])
  in
  let prepared = Info.prepare providers "session" in
  let rows = Info.rows prepared "current session" in
  Alcotest.(check (list string)) "strict, sorted and rechecked at publication"
    [ "Guide"; "Reference" ] (List.map (fun (item : Info.row) -> item.label) rows);
  Alcotest.(check (list (option string))) "tooltips are text or absent"
    [ None; Some "<plain>" ] (List.map (fun (item : Info.row) -> item.tooltip) rows);
  let all =
    Info.register Info.empty (fun () () ->
        List.init 132 (fun i ->
            row (string_of_int i) (Printf.sprintf "https://docs.example.test/%d" i)))
  in
  Alcotest.(check int) "accepts the full bounded set" 128
    (List.length (Info.rows (Info.prepare all ()) ()));
  (* the stop and resume controls of forge watch rows: grant ids only, and
     never both on one row *)
  let grant = String.make 32 'a' in
  let controls rows =
    Info.rows (Info.prepare (Info.register Info.empty (fun () () -> rows)) ()) ()
    |> List.map (fun (item : Info.row) -> (item.label, item.revoke, item.resume))
  in
  Alcotest.(check (list (triple string (option string) (option string))))
    "a stopped row carries its resume id; an invalid id is dropped; stop wins"
    [ ("active", Some grant, None); ("both", Some grant, None);
      ("invalid", None, None); ("stopped", None, Some grant) ]
    (controls
       [ { (row "stopped" "https://docs.example.test/1") with resume = Some grant };
         { (row "active" "https://docs.example.test/2") with revoke = Some grant };
         { (row "invalid" "https://docs.example.test/3") with resume = Some "../x" };
         { (row "both" "https://docs.example.test/4") with revoke = Some grant;
           resume = Some grant } ])
  ;
  let not_yet rows =
    Info.rows (Info.prepare (Info.register Info.empty (fun () () -> rows)) ()) ()
    |> List.map (fun (item : Info.row) -> (item.label, item.not_watching_yet))
  in
  Alcotest.(check (list (pair string bool)))
    "not watching yet only beside a stop control"
    [ ("approved", true); ("other", false) ]
    (not_yet
       [ { (row "approved" "https://docs.example.test/5") with revoke = Some grant;
           not_watching_yet = true };
         { (row "other" "https://docs.example.test/6") with not_watching_yet = true } ])
  ;
  let limit rows =
    Info.rows (Info.prepare (Info.register Info.empty (fun () () -> rows)) ()) ()
    |> List.map (fun (item : Info.row) -> (item.label, item.limit_reached))
  in
  Alcotest.(check (list (pair string bool)))
    "limit reached only on a row without a stop or resume control"
    [ ("active", false); ("full", true); ("resumable", false) ]
    (limit
       [ { (row "full" "https://docs.example.test/7") with limit_reached = true };
         { (row "active" "https://docs.example.test/8") with revoke = Some grant;
           limit_reached = true };
         { (row "resumable" "https://docs.example.test/9") with resume = Some grant;
           limit_reached = true } ])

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
            Alcotest.test_case "session info is local and checked at publication" `Quick session_info;
          ] );
      ]
