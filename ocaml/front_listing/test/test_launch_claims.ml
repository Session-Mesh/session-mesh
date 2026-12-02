(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Listing_files.claim_launch and forget_identity: respawn.claim_identity(..., "chosen", live=...,
   required=True) and respawn.forget_identity on the producer's registry; the conversation holder carried across an
   agent's stop (hold_across_stop, then kept or released) *)

let sid1 = "11111111-2222-4333-8444-555555555555"

let session name nonce = `Assoc [ ("name", `String name); ("created", `Null); ("nonce", `String nonce) ]
let listed name created nonce = `Assoc [ ("name", `String name); ("created", `Float created); ("nonce", `String nonce) ]

let files ?(log = ignore) conf = Listing_files.create ~conf_dir:conf ~wall:Unix.gettimeofday ~mono:Unix.gettimeofday ~log

let registry conf = Yojson.Safe.from_file (Filename.concat conf "session-identities.json")

let entries conf =
  match registry conf with
  | `Assoc f -> (match List.assoc_opt "entries" f with Some (`List l) -> l | _ -> [])
  | _ -> []

let names conf =
  List.map
    (function
      | `Assoc f -> (
          match List.assoc_opt "session" f with
          | Some (`Assoc s) -> (match List.assoc_opt "name" s with Some (`String n) -> n | _ -> "?")
          | _ -> "?")
      | _ -> "?")
    (entries conf)

let outcome =
  Alcotest.testable
    (fun ppf -> function
      | Ok None -> Fmt.string ppf "Ok None"
      | Ok (Some `Active) -> Fmt.string ppf "active"
      | Ok (Some `Held) -> Fmt.string ppf "held"
      | Ok (Some `Contested) -> Fmt.string ppf "contested"
      | Error e -> Fmt.pf ppf "Error %s" e)
    ( = )

let claim t name nonce live =
  Listing_files.claim_launch t ~session:(session name nonce) ~agent:"claude" ~sid:sid1 ~evidence:"launch:session-id" ~live

let claims () =
  let conf = Filename.temp_dir "launch-claims-" "" in
  let t = files conf in
  Alcotest.check outcome "a first launch is active" (Ok (Some `Active)) (claim t "a" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" []);
  Alcotest.(check (list string)) "written" [ "a" ] (names conf);
  (* "a" runs (the host lists it): another launch of the same conversation is held, nothing written *)
  let before = registry conf in
  Alcotest.check outcome "held by a listed holder" (Ok (Some `Held))
    (claim t "b" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" [ listed "a" 5. "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ]);
  Alcotest.(check bool) "nothing written" true (Yojson.Safe.equal before (registry conf));
  (* "a" is no longer listed: its entry is set aside and "b" holds the conversation *)
  Alcotest.check outcome "an unlisted holder is no holder" (Ok (Some `Active)) (claim t "b" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" []);
  Alcotest.(check (list string)) "a set aside, b holds it (as Python)" [ "a"; "b" ] (names conf);
  Alcotest.check outcome "an invalid id records nothing" (Ok None)
    (Listing_files.claim_launch t ~session:(session "c" "cccccccccccccccccccccccccccccccc") ~agent:"claude" ~sid:"not an id"
       ~evidence:"launch:session-id" ~live:[]);
  Alcotest.(check (result unit string)) "forget" (Ok ()) (Listing_files.forget_identity t ~session:(session "b" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
  Alcotest.(check (list string)) "b forgotten (as Python)" [ "a" ] (names conf)

let refusals () =
  let conf = Filename.temp_dir "launch-claims-newer-" "" in
  let path = Filename.concat conf "session-identities.json" in
  Out_channel.with_open_gen [ Open_wronly; Open_creat ] 0o600 path (fun oc ->
      output_string oc {|{"version": 2, "generation": 0, "entries": []}|});
  Alcotest.check outcome "a newer registry is never replaced" (Error "identity registry of a newer version: not replaced") (claim (files conf) "a" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" []);
  Alcotest.(check string) "left as it was" {|{"version": 2, "generation": 0, "entries": []}|}
    (In_channel.with_open_bin path In_channel.input_all);
  let denied = "open: Permission denied" in
  let read_only conf f =
    Unix.chmod conf 0o500;
    Fun.protect ~finally:(fun () -> Unix.chmod conf 0o700) f
  in
  if Unix.geteuid () <> 0 then begin
    (* the lock file exists: the lock is taken, the registry's write fails (atomic_write, logged) *)
    let conf = Filename.temp_dir "launch-claims-ro-" "" in
    Out_channel.with_open_gen [ Open_wronly; Open_creat ] 0o600 (Filename.concat conf "session-identities.json.lock") ignore;
    let logged = ref [] in
    read_only conf (fun () ->
        Alcotest.check outcome "a write that fails refuses the launch" (Error denied)
          (claim (files ~log:(fun l -> logged := l :: !logged) conf) "a" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" []));
    Alcotest.(check (list string)) "the failed write is logged" [ "respawn: identity registry not written: " ^ denied ] !logged;
    Alcotest.(check bool) "no registry" false (Sys.file_exists (Filename.concat conf "session-identities.json"));
    (* no lock file and a read-only folder: the lock itself fails, nothing logged *)
    let conf = Filename.temp_dir "launch-claims-nolock-" "" in
    let logged = ref [] in
    read_only conf (fun () ->
        Alcotest.check outcome "a lock that fails refuses the launch" (Error denied)
          (claim (files ~log:(fun l -> logged := l :: !logged) conf) "a" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" []));
    Alcotest.(check (list string)) "nothing logged" [] !logged
  end

let createds conf name =
  List.filter_map
    (function
      | `Assoc f -> (
          match List.assoc_opt "session" f with
          | Some (`Assoc s) when List.assoc_opt "name" s = Some (`String name) -> (
              match List.assoc_opt "created" s with Some (`Float c) -> Some c | Some (`Int c) -> Some (float_of_int c) | _ -> None)
          | _ -> None)
      | _ -> None)
    (entries conf)

(* the holder of a stopped agent's conversation carried to the incarnation the stop left: kept by the listing
   records while the restart runs, then settled (the start happened) or released (it did not) *)
let holds () =
  let conf = Filename.temp_dir "launch-holds-" "" in
  let now = ref 1000. in
  let t = Listing_files.create ~conf_dir:conf ~wall:(fun () -> !now) ~mono:(fun () -> !now) ~log:ignore in
  let nonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" in
  let a = listed "a" 5. nonce in
  Alcotest.check outcome "a holds the conversation" (Ok (Some `Active))
    (Listing_files.claim_launch t ~session:a ~agent:"claude" ~sid:sid1 ~evidence:"launch:session-id" ~live:[ a ]);
  let record () = ignore (Listing_files.record t ~mesh:[] ~host:None ~seen:[] ~nonces:[] ~order:!now) in
  let hold =
    match Listing_files.hold_across_stop t ~stopped:a ~created:6. with
    | Ok (Some h) -> h
    | Ok None -> Alcotest.fail "nothing carried"
    | Error e -> Alcotest.fail e
  in
  Alcotest.(check (list (float 0.))) "carried to the new incarnation" [ 5.; 6. ] (createds conf "a");
  (* past the grace, a listing that names neither incarnation: only the carried entry stays while the restart runs *)
  now := !now +. Mesh_identity.grace +. 10.;
  record ();
  Alcotest.(check (list (float 0.))) "kept while the restart runs" [ 6. ] (createds conf "a");
  Listing_files.keep_hold t hold;
  now := !now +. 1.;
  record ();
  Alcotest.(check (list (float 0.))) "settled: a listing read after the carry decides" [] (createds conf "a");
  Alcotest.(check bool) "no entry: nothing to carry" true
    (Listing_files.hold_across_stop t ~stopped:a ~created:7. = Ok None);
  (* a start known not to have happened: the carried entry removed *)
  let b = listed "b" 8. "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" in
  ignore (Listing_files.claim_launch t ~session:b ~agent:"claude" ~sid:sid1 ~evidence:"launch:session-id" ~live:[ b ]);
  (match Listing_files.hold_across_stop t ~stopped:b ~created:9. with
  | Ok (Some h) -> Listing_files.release_hold t h
  | Ok None | Error _ -> Alcotest.fail "b not carried");
  Alcotest.(check (list (float 0.))) "released: the registry as before the carry" [ 8. ] (createds conf "b")

let () =
  Alcotest.run "launch_claims"
    [
      ( "claims",
        [
          Alcotest.test_case "claim and forget" `Quick claims; Alcotest.test_case "refusals" `Quick refusals;
          Alcotest.test_case "holder across a stop" `Quick holds;
        ] );
    ]
