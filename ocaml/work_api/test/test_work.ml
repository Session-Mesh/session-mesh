(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The work relay against the vectors that Python answers. *)

open Vec
module W = Mesh_work_api

(* aiohttp's [response.content_type]: the value without its parameters *)
let mime v = match String.index_opt v ';' with Some i -> String.sub v 0 i | None -> v

let program_name = function Ok p -> `String (W.program_name p) | Error W.Unauthorized -> `Int 401 | Error Unsupported_media_type -> `Int 415

let caller_of c =
  W.caller
    ~authorization_header:(member "authorization" c = `Bool true)
    ~owner_cookie:(member "cookie" c <> `Bool false)
    ~content_type_header:(match member "content_type" c with `String s -> Some s | _ -> None)

let programs =
  cases "work.json" "programs" (fun c ->
      Alcotest.check json_testable "program" (member "expect" c)
        (program_name (W.program_of_body (caller_of c) (expand (string_of (member "body" c))))))

let getenv_of (env : json) key = match member key env with `String v -> Some v | _ -> None

let envs =
  cases "work.json" "envs" (fun c ->
      let child_env = if member "registration" c = `Bool true then W.child_env_read else W.child_env in
      let env = child_env ~getenv:(getenv_of (member "environ" c)) in
      Alcotest.check json_testable "env" (member "expect" c) (`Assoc (List.map (fun (k, v) -> (k, `String v)) env)))

let with_root f =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) (fun () -> f root)

let helpers =
  let document = load "work.json" in
  ignore document;
  cases "work.json" "helpers" (fun c ->
      with_root (fun root ->
          apply_fs root (match member "fs" c with `List l -> l | _ -> []);
          let environ =
            match member "environ" c with
            | `Assoc l -> `Assoc (List.map (fun (k, v) -> (k, match v with `String s -> `String (replace_all ~sub:"$ROOT" ~by:root s) | x -> x)) l)
            | x -> x
          in
          let installation =
            { W.getenv = getenv_of environ; home = Option.value (getenv_of environ "HOME") ~default:"/"; install_dir = "/nonexistent-install-dir" }
          in
          let got : json =
            match W.helper_command installation (string_of (member "program" c)) with
            | Ok (Some p) -> `String (replace_all ~sub:root ~by:"$ROOT" p)
            | Ok None -> `Null
            | Error `Not_absolute -> `String "error"
          in
          Alcotest.check json_testable "command" (member "expect" c) got))

let relays =
  cases "work.json" "relays" (fun c ->
      Eio_main.run @@ fun env ->
      with_root (fun root ->
          mkdir_p (Filename.concat root "bin");
          List.iter
            (fun name ->
              match member name c with
              | `String script ->
                  let path = Filename.concat root ("bin/work-" ^ name) in
                  write_file path ("#!/bin/sh\n" ^ script ^ "\n");
                  Unix.chmod path (match member "mode" c with `String m -> int_of_string ("0o" ^ m) | _ -> 0o755)
              | _ -> ())
            [ "read"; "write" ];
          let scenario_env = match member "env" c with `Assoc l -> l | _ -> [] in
          let getenv key =
            if key = "MESH_BIN_DIR" then
              Some (match member "env_bin" c with `String b -> b | _ -> Filename.concat root "bin")
            else match List.assoc_opt key scenario_env with Some (`String v) -> Some v | _ -> None
          in
          let installation = { W.getenv; home = "/"; install_dir = "/nonexistent-install-dir" } in
          let t = W.create ~clock:(Eio.Stdenv.clock env) ~mgr:(Eio.Stdenv.process_mgr env) installation in
          let body = expand (string_of (member "body" c)) in
          let got : json =
            match W.relay t (caller_of c) ~body with
            | W.Refused Unauthorized -> `Assoc [ ("status", `Int 401); ("text", `String "401: Unauthorized") ]
            | Refused Unsupported_media_type ->
                `Assoc [ ("status", `Int 415); ("text", `String "Content-Type must be application/json") ]
            | Internal_error -> `Assoc [ ("status", `Int 500) ]
            | Reply r ->
                `Assoc
                  [
                    ("status", `Int r.status);
                    ("content_type", `String (mime r.content_type));
                    ("cache", match r.cache_control with Some c -> `String c | None -> `Null);
                    ("body", `String (if String.length r.body < 5000 then r.body else Printf.sprintf "$long:%d" (String.length r.body)));
                  ]
          in
          Alcotest.check json_testable "reply" (member "expect" c) got))

let projects =
  cases "work.json" "projects" (fun c ->
      let seen = ref [] in
      let host body =
        seen := body :: !seen;
        match member "http" c with
        | `String text -> Error { W.Projects.http_status = 503; text }
        | _ -> Ok (member "reply" c)
      in
      let calls () = `Int (List.length !seen) in
      let got : json =
        match W.Projects.relay ~host ~body:(expand (string_of (member "body" c))) with
        | W.Projects.Rejected r ->
            `Assoc [ ("status", `Int r.status); ("text", if r.status = 413 then `Null else `String r.body); ("host_calls", calls ()) ]
        | Host_failed e -> `Assoc [ ("status", `Int e.http_status); ("text", `String e.text); ("host_calls", calls ()) ]
        | Reply r ->
            let parsed = Yojson.Safe.from_string r.body in
            `Assoc
              ([
                 ("status", `Int r.status);
                 ("content_type", `String (mime r.content_type));
                 ("cache", match r.cache_control with Some c -> `String c | None -> `Null);
                 ("body", parsed);
                 ("host_calls", calls ());
               ]
              @ if member "echo" c = `Bool true then [ ("host_received", List.hd !seen) ] else [])
      in
      Alcotest.check json_testable "projects" (member "expect" c) got)

let extra =
  let getenv l key = List.assoc_opt key l in
  [
    Alcotest.test_case "the deadline of a read" `Quick (fun () ->
        let t v = W.timeout_of (getenv (match v with Some v -> [ ("MESH_WORK_READ_TIMEOUT", v) ] | None -> [])) in
        let check = Alcotest.(check (float 1e-9)) in
        check "unset" 5. (t None);
        check "number" 12. (t (Some "12"));
        check "fraction" 0.5 (t (Some "0.5"));
        check "trimmed" 7. (t (Some " 7 "));
        check "zero" 5. (t (Some "0"));
        check "zero fraction" 5. (t (Some "0.0"));
        check "bad" 5. (t (Some "abc"));
        check "negative" 5. (t (Some "-3"));
        check "six digits" 5. (t (Some "123456"));
        check "five digits" 99999. (t (Some "99999"));
        check "trailing dot" 5. (t (Some "3."));
        check "exponent" 5. (t (Some "1e2")));
    Alcotest.test_case "the default locations" `Quick (fun () ->
        let i = { W.getenv = (fun _ -> None); home = "/h"; install_dir = "/srv/mesh" } in
        Alcotest.(check (result string (of_pp (fun _ _ -> ())))) "runtime" (Ok "/srv/mesh/bin") (W.runtime_bin i);
        Alcotest.(check string) "switch" "/srv/mesh/_opam/bin" (W.switch_bin i));
    Alcotest.test_case "a body of 16 KiB nested as deep as it can be is still read" `Quick (fun () ->
        let caller = W.caller ~authorization_header:false ~owner_cookie:true ~content_type_header:(Some "application/json") in
        let nest n = {|{"op":"answer","x":|} ^ String.make n '[' ^ String.make n ']' ^ "}" in
        let depth = (16384 - 22) / 2 in
        Alcotest.(check bool) "write" true (W.program_of_body caller (nest depth) = Ok W.Work_write);
        Alcotest.(check bool) "too deep for the bound is read" true
          (W.program_of_body caller ({|{"x":|} ^ String.make 21000 '[' ^ String.make 21000 ']' ^ {|,"op":"answer"}|}) = Ok W.Work_read);
        (* and a project request of the deepest accepted nesting does not exhaust the stack *)
        let deepest = {|{"op":"project_list","x":|} ^ String.make 19000 '[' ^ String.make 19000 ']' ^ "}" in
        match W.Projects.relay ~host:(fun _ -> Ok `Null) ~body:deepest with
        | W.Projects.Reply _ -> ()
        | _ -> Alcotest.fail "refused");
    Alcotest.test_case "python's json.dumps escaping" `Quick (fun () ->
        Alcotest.(check string) "escaped" {|{"a": ["\u00e9\ud83d\ude00\u007f\u0001\n\"\\/", 1.5, null, true]}|}
          (Mesh_project_reads.Pyjson.dumps_default
             (`Assoc [ ("a", `List [ `String "\xc3\xa9\xf0\x9f\x98\x80\x7f\x01\n\"\\/"; `Float 1.5; `Null; `Bool true ]) ])));
    Alcotest.test_case "at most four programs run at once" `Slow (fun () ->
        Eio_main.run @@ fun env ->
        with_root (fun root ->
            mkdir_p (Filename.concat root "bin");
            write_file (Filename.concat root "bin/work-read") "#!/bin/sh\nsleep 1\nprintf '{}\\n'\n";
            Unix.chmod (Filename.concat root "bin/work-read") 0o755;
            let getenv = function "MESH_BIN_DIR" -> Some (Filename.concat root "bin") | _ -> None in
            let t =
              W.create ~clock:(Eio.Stdenv.clock env) ~mgr:(Eio.Stdenv.process_mgr env)
                { W.getenv; home = "/"; install_dir = "/x" }
            in
            let caller = W.caller ~authorization_header:false ~owner_cookie:true ~content_type_header:None in
            let statuses =
              Eio.Fiber.List.map
                (fun _ -> match W.relay t caller ~body:"{}" with W.Reply r -> r.status | _ -> 0)
                [ 1; 2; 3; 4; 5 ]
            in
            Alcotest.(check (list int)) "four served, one busy" [ 200; 200; 200; 200; 503 ] (List.sort compare statuses)));
  ]

let () =
  Alcotest.run "work"
    [ ("programs", programs); ("envs", envs); ("helpers", helpers); ("relays", relays); ("projects", projects); ("more", extra) ]
