(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let with_store f =
  let dir = Filename.temp_dir ~perms:0o700 "shared-pins-" "" in
  Fun.protect ~finally:(fun () -> ignore (Sys.command ("rm -rf " ^ Filename.quote dir)))
    (fun () -> f dir (Filename.concat dir "pinned-sessions.json"))

let write path text = Out_channel.with_open_bin path (fun channel -> output_string channel text)
let read path = In_channel.with_open_bin path In_channel.input_all
let pin ?(agent = "claude") ?(label = "label") ?(guessed = false) id =
  `Assoc ([ "agent", `String agent; "id", `String id; "label", `String label ]
    @ (if guessed then [ "guessed", `Bool true ] else []))
let command op value = Some [ "op", `String op; "pin", value ]
let status expected (reply : G5_http.reply) = Alcotest.(check int) "HTTP status" expected reply.status
let body (reply : G5_http.reply) = match reply.body with G5_http.Json value -> value | _ -> Alcotest.fail "not JSON"
let pins reply = body reply |> Yojson.Safe.Util.member "pins" |> Yojson.Safe.Util.to_list

module Supported = struct
  include Fixture_client.Client
  module Entry = struct
    include Fixture_client.Client.Entry
    let capability = function Mesh_agentcap.History -> Mesh_agentcap.Supported | feature -> Fixture_client.Client.Entry.capability feature
  end
end
module Unknown = struct
  include Fixture_client.Client
  module Entry = struct
    include Fixture_client.Client.Entry
    let capability = function Mesh_agentcap.History -> Mesh_agentcap.Unknown | feature -> Fixture_client.Client.Entry.capability feature
  end
end

let registry_eligibility () = with_store @@ fun dir path ->
  let call registry command = Shared_pins.handle ~registry ~dir command in
  let unavailable = Client_registry.create ~required:[] [ (module Fixture_client.Client) ] in
  let positive = Client_registry.create ~required:[] [ (module Supported) ] in
  let unknown = Client_registry.create ~required:[] [ (module Unknown) ] in
  let value = pin ~agent:"fixture-cli" ~guessed:true "owned-conversation" in
  status 400 (call unavailable (command "pin" value));
  status 400 (call unknown (command "pin" value));
  Alcotest.(check bool) "refusal does not create a store" false (Sys.file_exists path);
  let reply = call positive (command "pin" value) in
  status 200 reply;
  Alcotest.(check bool) "independent client persists its exact identity and guessed mark" true (pins reply = [ value ]);
  Alcotest.(check int) "private mode" 0o600 ((Unix.stat path).st_perm land 0o777);
  let before = read path in
  status 503 (call unavailable None);
  Alcotest.(check string) "unsupported stored client is preserved, never replaced with an empty file" before (read path);
  status 200 (call positive (Some [ "op", `String "unpin"; "agent", `String "fixture-cli"; "id", `String "owned-conversation" ]));
  Alcotest.(check int) "unpin result" 0 (List.length (pins (call positive None)))

let builtin_and_shape () = with_store @@ fun dir path ->
  let call = Shared_pins.handle ~registry:Mesh_clients.registry ~dir in
  let names = [ "claude"; "codex"; "pi"; "opencode"; "gemini"; "agy"; "copilot"; "vibe" ] in
  List.iteri (fun i agent -> status 200 (call (command "pin" (pin ~agent (Printf.sprintf "owned-%08d" i))))) names;
  Alcotest.(check int) "all eight builtins remain eligible" 8 (List.length (pins (call None)));
  let before = read path in
  List.iter (fun value -> status 400 (call (command "pin" value)))
    [ pin ~agent:"shell" "owned-identity"; pin ~agent:"unregistered-client" "owned-identity";
      pin "--bad-id"; pin "short"; pin (String.make 65 'x'); pin "owned/id";
      `Assoc [ "agent", `String "claude"; "id", `String "owned-id"; "label", `String "x"; "folder", `String "/fixture" ];
      `Assoc [ "agent", `String "claude"; "id", `String "owned-id"; "label", `String "x"; "guessed", `Bool false ] ];
  status 400 (call (Some [ "op", `String "pin"; "pin", pin "owned-identity"; "extra", `Null ]));
  status 400 (call (Some [ "op", `String "unpin"; "agent", `String "claude"; "id", `String "owned-identity"; "label", `String "x" ]));
  Alcotest.(check string) "invalid mutations preserve complete bytes" before (read path);
  let emoji = "\240\159\152\128" in
  let astral n = String.concat "" (List.init n (fun _ -> emoji)) in
  status 200 (call (command "pin" (pin ~label:(astral 128) "unicode-identity")));
  let before = read path in
  status 400 (call (command "rename" (pin ~label:(astral 129) "unicode-identity")));
  status 400 (call (command "pin" (pin ~label:(String.make 1 (Char.chr 255)) "invalid-utf8")));
  Alcotest.(check string) "UTF-16 label limit and UTF-8 refusal preserve store" before (read path)

let limits_and_atomic_replace () = with_store @@ fun dir path ->
  let call = Shared_pins.handle ~registry:Mesh_clients.registry ~dir in
  let initial = List.init 100 (fun i -> pin (Printf.sprintf "owned-%08d" i)) in
  write path (Yojson.Safe.to_string (`List initial));
  Unix.chmod path 0o600;
  let before = read path and inode = (Unix.stat path).st_ino in
  status 200 (call None);
  status 409 (call (command "pin" (pin "new-identity")));
  Alcotest.(check string) "100-pin limit preserves bytes" before (read path);
  Alcotest.(check int) "refused overflow leaves file identity" inode (Unix.stat path).st_ino;
  status 200 (call (command "rename" (pin ~label:"renamed" "owned-00000000")));
  Alcotest.(check int) "rename keeps count" 100 (List.length (pins (call None)));
  Alcotest.(check bool) "successful mutation replaces rather than overwrites inode" true ((Unix.stat path).st_ino <> inode);
  Alcotest.(check int) "replacement keeps private mode" 0o600 ((Unix.stat path).st_perm land 0o777);
  let before = read path in
  status 200 (call (command "rename" (pin "absent-identity")));
  Alcotest.(check string) "rename of absent identity is a no-op" before (read path)

let malformed_store_preserved () = with_store @@ fun dir path ->
  let call = Shared_pins.handle ~registry:Mesh_clients.registry ~dir in
  let empty_at_limit = "[]" ^ String.make (262144 - 2) ' ' in
  write path empty_at_limit;
  status 200 (call None);
  List.iter (fun contents ->
    write path contents;
    status 503 (call None);
    status 503 (call (command "pin" (pin "owned-identity")));
    Alcotest.(check string) "unusable store never rewritten" contents (read path))
    [ empty_at_limit ^ " "; "{"; "{}";
      Yojson.Safe.to_string (`List (List.init 101 (fun i -> pin (Printf.sprintf "owned-%08d" i))));
      Yojson.Safe.to_string (`List [ pin ~agent:"unregistered-client" "owned-identity" ]) ]

let () = Alcotest.run "declared shared pins" [
  "registry", [ "independent History capability and storage", `Quick, registry_eligibility ];
  "store", [ "builtin and closed mutation shapes", `Quick, builtin_and_shape;
    "count and atomic private replacement", `Quick, limits_and_atomic_replace;
    "byte limit and malformed store preservation", `Quick, malformed_store_preserved ] ]
