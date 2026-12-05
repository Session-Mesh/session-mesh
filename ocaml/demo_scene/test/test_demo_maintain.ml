(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh_demo_maintain_main (Demo_maintain) on real private store files in a
   temporary directory, with a fake PTY host. No Python: the store is seeded
   through the library, and the answers are checked as text. *)

open Board_ids
module J = Yojson.Safe
module Store = Demo_store.Make (Demo_file_backend)

let scratch =
  let d = Filename.temp_file "demo-maintain-test" "" in
  Sys.remove d;
  Unix.mkdir d 0o700;
  d

let rec remove_tree path =
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> ()
  | { st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun f -> remove_tree (Filename.concat path f)) (try Sys.readdir path with Sys_error _ -> [||]);
      (try Unix.rmdir path with Unix.Unix_error _ -> ())
  | _ -> ( try Unix.unlink path with Unix.Unix_error _ -> ())

let () = at_exit (fun () -> remove_tree scratch)
let counter = ref 0

let fresh_conf () =
  incr counter;
  let d = Filename.concat scratch (Printf.sprintf "conf%d" !counter) in
  Unix.mkdir d 0o700;
  d

let name s = Option.get (Name.of_string s)
let created f = Option.get (Created.of_float f)
let backend conf = Demo_file_backend.of_scenes_path (Option.get (Store_path.of_string (Filename.concat conf "demo-scenes.json")))

let live l =
  Demo_call.live_of_rows (List.map (fun (n, c) -> `Assoc [ ("name", `String n); ("created", `Float c) ]) l)

let scene title =
  Demo_scene.Submitted.of_json
    (`Assoc
      [ ("format", `String "mesh-scene-v0"); ("version", `Int 0); ("title", `String title); ("theme", `String "dark");
        ("nodes", `List []) ])

let ok = function Ok v -> v | Error e -> Alcotest.failf "store: %s" (Demo_store.error_message e)

(* Runs the command; the host lists [sessions] ([None]: unreachable). *)
let run ?(sessions = Some []) conf args =
  let out = Buffer.create 64 and err = ref [] in
  let env =
    {
      Demo_maintain.conf_dir = conf;
      sessions = (fun () -> Option.map (List.map (fun (n, c) -> `Assoc [ ("name", `String n); ("created", `Float c) ])) sessions);
      out = Buffer.add_string out;
      err = (fun l -> err := l :: !err);
    }
  in
  let code = Demo_maintain.run env args in
  (code, Buffer.contents out, List.rev !err)

let check_run label ~code ?out ?err (c, o, e) =
  Alcotest.(check int) (label ^ ": exit") code c;
  Option.iter (fun expected -> Alcotest.(check string) (label ^ ": stdout") expected o) out;
  Option.iter (fun expected -> Alcotest.(check (list string)) (label ^ ": stderr") expected e) err

let delete_args ?(confirm = true) ?catalog ~n ~c ~current () =
  [ "delete"; "--name"; n; "--created"; c; "--expected-current"; string_of_int current ]
  @ (match catalog with Some d -> [ "--expected-catalog"; d ] | None -> [])
  @ if confirm then [ "--confirm-delete" ] else []

let test_list_empty () =
  let conf = fresh_conf () in
  check_run "empty store" ~code:0 ~out:"[]\n" ~err:[] (run conf [ "list" ])

let test_list_and_delete_legacy () =
  let conf = fresh_conf () in
  let b = backend conf in
  let l = live [ ("alpha", 1.5); ("beta", 2.) ] in
  ignore (ok (Store.replace b l (name "alpha") (scene "a")));
  ignore (ok (Store.replace b l (name "beta") (scene "b")));
  let listing = {|[
  {
    "name": "alpha",
    "created": 1.5,
    "current": 1,
    "revisions": 2
  },
  {
    "name": "beta",
    "created": 2.0,
    "current": 1,
    "revisions": 2
  }
]
|} in
  check_run "list" ~code:0 ~out:listing ~err:[] (run conf [ "list" ]);
  (* The listing is valid JSON with only identity and revision metadata. *)
  (match J.from_string listing with `List [ `Assoc a; _ ] -> Alcotest.(check int) "four fields" 4 (List.length a) | _ -> Alcotest.fail "shape");
  let sessions = Some [ ("alpha", 1.5) ] in
  let refusal label args err =
    check_run label ~code:1 ~out:"" ~err:[ "mesh_demo_maintain_main: " ^ err ] (run ~sessions conf args);
    check_run (label ^ ": store unchanged") ~code:0 ~out:listing (run conf [ "list" ])
  in
  refusal "active session" (delete_args ~n:"alpha" ~c:"1.5" ~current:1 ()) "Session still active";
  refusal "revision changed" (delete_args ~n:"beta" ~c:"2" ~current:2 ()) "Archive missing or revision changed";
  refusal "another incarnation" (delete_args ~n:"beta" ~c:"3" ~current:1 ()) "Archive missing or revision changed";
  refusal "catalog digest for a legacy archive" (delete_args ~catalog:(String.make 64 'a') ~n:"beta" ~c:"2" ~current:1 ())
    "Catalog missing or changed";
  refusal "digest of the wrong shape" (delete_args ~catalog:"ABC" ~n:"beta" ~c:"2" ~current:1 ()) "Invalid demo identity";
  refusal "negative revision" (delete_args ~n:"beta" ~c:"2" ~current:(-1) ()) "Invalid demo identity";
  refusal "non finite creation time" (delete_args ~n:"beta" ~c:"nan" ~current:1 ()) "Invalid demo identity";
  check_run "host unreachable" ~code:1 ~out:"" ~err:[ "mesh_demo_maintain_main: Session list unavailable" ]
    (run ~sessions:None conf (delete_args ~n:"beta" ~c:"2" ~current:1 ()));
  check_run "still listed" ~code:0 ~out:listing (run conf [ "list" ]);
  check_run "delete an inactive archive" ~code:0
    ~out:"Archive legacy deleted: exact incarnation and revision confirmed. Run list again to check the other archives of this incarnation.\n"
    ~err:[]
    (run ~sessions conf (delete_args ~n:"beta" ~c:"2" ~current:1 ()));
  check_run "only alpha is left" ~code:0
    ~out:"[\n  {\n    \"name\": \"alpha\",\n    \"created\": 1.5,\n    \"current\": 1,\n    \"revisions\": 2\n  }\n]\n"
    (run conf [ "list" ])

let test_catalog_then_legacy () =
  let conf = fresh_conf () in
  let b = backend conf in
  let l = live [ ("gamma", 7.) ] in
  ignore (ok (Store.replace b l (name "gamma") (scene "g")));
  let _ = ok (Store.create_demo b ~new_id:Demo_state.Demo_id.random l (name "gamma") (scene "named")) in
  let digest =
    match ok (Store.archives b) with
    | [ { Demo_store.catalog = Some (1, d); _ } ] -> Demo_store.Digest.to_string d
    | _ -> Alcotest.fail "one archive with a catalog of one demo"
  in
  let _, listing, _ = run conf [ "list" ] in
  (match J.from_string listing with
  | `List [ `Assoc fields ] ->
      Alcotest.(check (option string)) "catalog digest printed" (Some digest)
        (match List.assoc_opt "catalog_digest" fields with Some (`String d) -> Some d | _ -> None);
      Alcotest.(check bool) "demo count printed" true (List.assoc_opt "demos" fields = Some (`Int 1))
  | _ -> Alcotest.fail "list shape");
  check_run "named demos need their digest" ~code:1 ~out:""
    ~err:[ "mesh_demo_maintain_main: Catalog missing or changed" ]
    (run conf (delete_args ~n:"gamma" ~c:"7" ~current:1 ()));
  check_run "the catalog goes first" ~code:0
    ~out:"Archive catalog deleted: exact incarnation and revision confirmed. Run list again to check the other archives of this incarnation.\n"
    (run conf (delete_args ~catalog:digest ~n:"gamma" ~c:"7" ~current:1 ()));
  check_run "then the scene, without a digest" ~code:0
    ~out:"Archive legacy deleted: exact incarnation and revision confirmed. Run list again to check the other archives of this incarnation.\n"
    (run conf (delete_args ~n:"gamma" ~c:"7" ~current:1 ()));
  check_run "nothing left" ~code:0 ~out:"[]\n" (run conf [ "list" ])

let test_usage () =
  let conf = fresh_conf () in
  let b = backend conf in
  ignore (ok (Store.replace b (live [ ("alpha", 1.) ]) (name "alpha") (scene "a")));
  let usage label args =
    let code, out, err = run conf args in
    Alcotest.(check int) (label ^ ": exit") 2 code;
    Alcotest.(check string) (label ^ ": stdout") "" out;
    Alcotest.(check bool) (label ^ ": usage on stderr") true (List.mem Demo_maintain.usage err)
  in
  usage "no command" [];
  usage "unknown command" [ "purge" ];
  usage "list with an argument" [ "list"; "--all" ];
  usage "no confirmation" (delete_args ~confirm:false ~n:"alpha" ~c:"1" ~current:1 ());
  usage "no name" [ "delete"; "--created"; "1"; "--expected-current"; "1"; "--confirm-delete" ];
  usage "a revision that is not an integer"
    [ "delete"; "--name"; "alpha"; "--created"; "1"; "--expected-current"; "one"; "--confirm-delete" ];
  List.iter
    (fun (label, c, cur) ->
      usage label [ "delete"; "--name"; "alpha"; "--created"; c; "--expected-current"; cur; "--confirm-delete" ])
    [ ("hexadecimal created", "0x10", "1"); ("octal created", "0o7", "1"); ("binary created", "0b1", "1");
      ("underscore created", "1_0", "1"); ("hexadecimal revision", "1", "0x10"); ("octal revision", "1", "0o7");
      ("binary revision", "1", "0b1"); ("underscore revision", "1", "1_0") ];
  usage "an option without its value" [ "delete"; "--name" ];
  check_run "the equals form" ~code:0
    (run ~sessions:(Some []) conf
       [ "delete"; "--name=alpha"; "--created=1"; "--expected-current=1"; "--confirm-delete" ])

let () =
  Alcotest.run "demo-maintain"
    [
      ( "mesh_demo_maintain_main",
        [
          Alcotest.test_case "list on an empty store" `Quick test_list_empty;
          Alcotest.test_case "list, refusals and delete of a legacy archive" `Quick test_list_and_delete_legacy;
          Alcotest.test_case "catalog first, then the scene" `Quick test_catalog_then_legacy;
          Alcotest.test_case "usage errors" `Quick test_usage;
        ] );
    ]
