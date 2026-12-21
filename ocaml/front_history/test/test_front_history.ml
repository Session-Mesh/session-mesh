(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The History owner (Front_history) on a temporary home: the scan and the
   requests, the database served in process, the literal search replaced by a
   newer one, the lifecycle. The HTTP answers are checked against server.py's recorded answers in
   tests/web-front-history.test.ts. *)

module H = Front_history
module I = Mesh_history_index

let sid = "0a1b2c3d-1111-2222-3333-444455556666"

let rec mkdir_p d =
  if not (Sys.file_exists d) then (
    mkdir_p (Filename.dirname d);
    Unix.mkdir d 0o755)

let rec rm_rf p =
  match Unix.lstat p with
  | exception Unix.Unix_error _ -> ()
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun n -> rm_rf (Filename.concat p n)) (Sys.readdir p);
      Unix.rmdir p
  | _ -> Unix.unlink p

let write path text =
  mkdir_p (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let with_home f =
  let dir = Filename.temp_dir "front-history" "" in
  Fun.protect ~finally:(fun () -> rm_rf dir) (fun () -> f dir)

let env ?(vars = []) home : I.env =
  let at p = Filename.concat home p in
  {
    I.home;
    claude = at ".claude";
    codex = at ".codex";
    cache_file = at "cache/history.json";
    conf_dir = at "conf";
    getenv = (fun k -> List.assoc_opt k vars);
    now = Unix.gettimeofday;
    now_ns = (fun () -> int_of_float (Unix.gettimeofday () *. 1e9));
    mono = Unix.gettimeofday;
    rand = (fun () -> Random.bits () lor (Random.bits () lsl 30));
    which = (fun _ -> false);
    log = (fun _ -> ());
  }

let transcript home id text =
  let path = Filename.concat home (Printf.sprintf ".claude/projects/-x/%s.jsonl" id) in
  write path
    (Printf.sprintf
       {|{"type":"user","timestamp":"2026-10-01T10:00:00Z","cwd":"/w","message":{"content":%S}}
|}
       text);
  let old = Unix.gettimeofday () -. 3600. in
  Unix.utimes path old old;
  path

let owner ?(database = false) ?(opencode = I.no_opencode) home =
  let e = env home in
  H.create
    {
      H.env = e;
      opencode;
      oc_texts = (fun ~kind:_ ~sid:_ ~after:_ ~upto:_ -> None);
      codex_titles = (fun ~db:_ -> Error ());
      database = (if database then Some (H.real_database ~env:e) else None);
    }

let run f =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  f ~sw ~clock ~mgr:(Eio.Stdenv.process_mgr env)

let ids items =
  List.map
    (function
      | `Assoc l -> (
          match List.assoc_opt "id" l with Some (`String s) -> s | _ -> "?")
      | _ -> "?")
    items

let sid_rule () =
  let ok s = Option.is_some (H.Sid.of_string s) in
  Alcotest.(check bool) "uuid" true (ok sid);
  Alcotest.(check bool) "eight" true (ok "abcdefgh");
  Alcotest.(check bool) "seven" false (ok "abcdefg");
  Alcotest.(check bool) "sixty-four" true (ok (String.make 64 'a'));
  Alcotest.(check bool) "sixty-five" false (ok (String.make 65 'a'));
  Alcotest.(check bool) "dash first" false (ok "-abcdefgh");
  Alcotest.(check bool) "underscore first" false (ok "_abcdefgh");
  Alcotest.(check bool) "underscore inside" true (ok "a_bcdefgh");
  Alcotest.(check bool) "slash" false (ok "abcd/efgh");
  Alcotest.(check bool) "newline" false (ok "abcdefgh\n");
  Alcotest.(check bool) "non-ASCII" false (ok "abcdéfgh")

let scan_and_requests database () =
  with_home @@ fun home ->
  let path = transcript home sid "hello there" in
  run @@ fun ~sw ~clock ~mgr:_ ->
  let h = owner ~database home in
  H.start ~sw ~clock h;
  let scan = H.scan h in
  Alcotest.(check bool)
    "a running scan is shared" true
    (H.scan_done scan || H.scan h == scan);
  Alcotest.(check bool)
    "the scan ends" true
    (H.await_scan h scan ~timeout:30. = `Done);
  let status = H.call h H.Status in
  Alcotest.(check bool) "not degraded" false status.degraded;
  (match H.call h (H.Listing None) with
  | Ok (items, gone, full) ->
      Alcotest.(check (list string)) "listed" [ sid ] (ids items);
      Alcotest.(check int) "nothing gone" 0 (List.length gone);
      Alcotest.(check bool) "full" true full
  | Error (H.Raised e) -> Alcotest.fail e);
  (match H.call h (H.Listing (Some status.gen)) with
  | Ok (items, _, full) ->
      Alcotest.(check int) "no change since the generation" 0 (List.length items);
      Alcotest.(check bool) "a delta" false full
  | Error (H.Raised e) -> Alcotest.fail e);
  let s = Option.get (H.Sid.of_string sid) in
  Alcotest.(check bool)
    "detail" true
    (Option.is_some (H.call h (H.Detail (Mesh_history_state.Agent.Claude, s))));
  Alcotest.(check bool)
    "codex has no such conversation" true
    (H.call h (H.Detail (Mesh_history_state.Agent.Codex, s)) = None);
  Alcotest.(check (list string)) "declared history holder" [ path ]
    (H.call h (H.Holders (Mesh_history_state.Agent.Claude, s)));
  Alcotest.(check (option string)) "declared newest conversation" (Some sid)
    (H.call h (H.Newest_for { agent = Mesh_history_state.Agent.Claude; cwd = "/w"; since = 0.; exclude = [] }));
  Alcotest.(check (option (pair string string))) "declared account detail" (Some ("/w", path))
    (H.call h (H.Account_detail (Mesh_history_state.Agent.Claude, s, Filename.concat home ".claude")));
  (match H.call h (H.Delete (Mesh_history_state.Agent.Opencode, s)) with
  | Error H.Not_found -> ()
  | _ -> Alcotest.fail "an unknown conversation is not found");
  (match H.call h (H.Delete (Mesh_history_state.Agent.Claude, s)) with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "an old transcript is deleted");
  Alcotest.(check bool) "the file is gone" false (Sys.file_exists path);
  (match H.call h (H.Listing (Some status.gen)) with
  | Ok (_, gone, _) ->
      Alcotest.(check int) "the delete is a gone entry" 1 (List.length gone)
  | Error (H.Raised e) -> Alcotest.fail e);
  Alcotest.(check (list string))
    "no OpenCode store" []
    (H.search_store h "hello there");
  H.shutdown h;
  H.shutdown h;
  Alcotest.(check bool)
    "the cache is written at shutdown" true
    (Sys.file_exists (Filename.concat home "cache/history.json"));
  if database then (
    let db = Filename.concat home "cache/history.sqlite" in
    Alcotest.(check bool) "the database exists" true (Sys.file_exists db);
    Array.iter
      (fun name ->
        if String.starts_with ~prefix:"history.sqlite" name then
          Alcotest.(check int)
            (name ^ " is private") 0o600
            ((Unix.stat (Filename.concat (Filename.dirname db) name)).Unix.st_perm
            land 0o777))
      (Sys.readdir (Filename.dirname db)));
  (match H.call h H.Status with
  | exception H.Shut_down -> ()
  | _ -> Alcotest.fail "a request after shutdown");
  match H.scan h with
  | exception H.Shut_down -> ()
  | _ -> Alcotest.fail "a scan after shutdown"

(* OpenCode's store is read without the guard: a request during a slow store
   read answers before it ends *)
let slow_store () =
  with_home @@ fun home ->
  ignore (transcript home sid "hello there" : string);
  let reading = Atomic.make false in
  let opencode =
    {
      I.no_opencode with
      I.oc_sync =
        (fun ~now:_ ~known:_ ~broken:_ ~seen:_ ~put:_ ~rand:_ ->
          Atomic.set reading true;
          Unix.sleepf 2.;
          false);
    }
  in
  run @@ fun ~sw ~clock ~mgr:_ ->
  let h = owner ~opencode home in
  H.start ~sw ~clock h;
  let scan = H.scan h in
  while not (Atomic.get reading) do
    Eio.Time.sleep clock 0.01
  done;
  let t0 = Unix.gettimeofday () in
  (match H.call h (H.Listing None) with
  | Ok (items, _, _) -> Alcotest.(check (list string)) "listed" [ sid ] (ids items)
  | Error (H.Raised e) -> Alcotest.fail e);
  Alcotest.(check bool)
    "answered during the store read" true
    (Unix.gettimeofday () -. t0 < 1.);
  Alcotest.(check bool) "the scan still runs" false (H.scan_done scan);
  H.shutdown h

let not_started () =
  with_home @@ fun home ->
  let h = owner home in
  match H.scan h with
  | exception H.Shut_down -> ()
  | _ -> Alcotest.fail "a scan before start"

let literal_search () =
  with_home @@ fun home ->
  run @@ fun ~sw ~clock ~mgr ->
  let h = owner home in
  H.start ~sw ~clock h;
  (match H.literal_search h ~mgr [ "printf"; "a\nb\r\nc" ] with
  | Ok lines -> Alcotest.(check (list string)) "lines" [ "a"; "b"; "c" ] lines
  | Error _ -> Alcotest.fail "printf");
  (match H.literal_search h ~mgr [ "sh"; "-c"; "exit 1" ] with
  | Ok lines -> Alcotest.(check (list string)) "no match" [] lines
  | Error _ -> Alcotest.fail "an exit status is not a replacement");
  let first, second =
    Eio.Fiber.pair
      (fun () -> H.literal_search h ~mgr [ "sleep"; "30" ])
      (fun () ->
        Eio.Time.sleep clock 0.3;
        H.literal_search h ~mgr [ "printf"; "x" ])
  in
  (match first with
  | Error H.Replaced -> ()
  | Ok _ | Error H.Timed_out -> Alcotest.fail "the older search is replaced");
  (match second with
  | Ok [ "x" ] -> ()
  | Ok _ | Error _ -> Alcotest.fail "the newer search answers");
  H.shutdown h

let local_database_switch () =
  let config vars =
    {
      History_db_local.database = "/x/history.sqlite";
      getenv = (fun k -> List.assoc_opt k vars);
    }
  in
  Alcotest.(check bool) "zero still disables" false
    (History_db_local.enabled (config [ ("MESH_HISTORY_DB_DISABLE", "0") ]));
  List.iter (fun (raw, expected) ->
      let getenv = (config [ ("MESH_HISTORY_CMD", raw) ]).getenv in
      Alcotest.(check (option string)) "untrimmed override" expected
        (History_db_process.command ~getenv))
    [ ("", None); (" ", Some " "); ("helper", Some "helper") ];
  Alcotest.(check bool) "default" true (History_db_local.enabled (config []));
  Alcotest.(check bool)
    "disabled" false
    (History_db_local.enabled (config [ ("MESH_HISTORY_DB_DISABLE", "1") ]));
  Alcotest.(check bool)
    "empty disable is unset" true
    (History_db_local.enabled (config [ ("MESH_HISTORY_DB_DISABLE", "") ]));
  Alcotest.(check bool)
    "a command that is not executable" false
    (History_db_local.enabled (config [ ("MESH_HISTORY_CMD", "/nonexistent") ]));
  Alcotest.(check bool)
    "an executable command" true
    (History_db_local.enabled (config [ ("MESH_HISTORY_CMD", "/bin/sh") ]));
  Alcotest.(check string)
    "beside the cache" "/c/history.sqlite"
    (History_db_local.database_of_cache_file "/c/history.json")

(* History_db_process: the MESH_HISTORY_CMD helper as a child process, one
   line per request; a late reply of an abandoned read is dropped *)
let process_transport () =
  let dir = Filename.temp_dir "history-process-" "" in
  let helper = Filename.concat dir "helper" in
  let seen = Filename.concat dir "seen" in
  Out_channel.with_open_bin helper (fun oc ->
      Printf.fprintf oc
        {|#!/bin/sh
echo "$MESH_HISTORY_DB" > '%s'
n=0
while read -r line; do
  n=$((n + 1))
  case "$line" in *slow*) sleep 1;; esac
  case "$line" in *bye*) exit 0;; esac
  printf '{"ok":true,"n":%%d}\n' "$n"
done
|}
        seen);
  Unix.chmod helper 0o700;
  let module T = History_db_process.Make (struct
    let command = helper

    let config =
      {
        History_db_local.database = Filename.concat dir "history.sqlite";
        getenv = (fun _ -> None);
      }
  end) in
  let n = function
    | Ok (`Assoc l) -> (match List.assoc_opt "n" l with Some (`Int n) -> n | _ -> -1)
    | Ok _ -> -2
    | Error T.Read_timeout -> -3
    | Error T.Timeout -> -4
    | Error T.Eof -> -5
    | Error (T.Io _ | T.Bad_reply) -> -6
  in
  match T.start () with
  | `No_helper | `Cannot_start _ -> Alcotest.fail "the helper starts"
  | `Started p ->
      Alcotest.(check int) "first" 1 (n (T.exchange p ~timeout:5. ~read:false (`Assoc [])));
      Alcotest.(check string) "the database it is given"
        (Filename.concat dir "history.sqlite\n")
        (In_channel.with_open_bin seen In_channel.input_all);
      Alcotest.(check int) "a read not answered in time" (-3)
        (n (T.exchange p ~timeout:0.2 ~read:true (`Assoc [ ("q", `String "slow") ])));
      Alcotest.(check bool) "still running" true (T.alive p);
      Alcotest.(check int) "its late reply is dropped" 3
        (n (T.exchange p ~timeout:5. ~read:false (`Assoc [])));
      Alcotest.(check int) "a helper that exits" (-5)
        (n (T.exchange p ~timeout:5. ~read:false (`Assoc [ ("q", `String "bye") ])));
      T.stop p;
      Alcotest.(check bool) "stopped" false (T.alive p);
      Alcotest.(check int) "nothing after stop" (-5) (n (T.exchange p ~timeout:1. ~read:false (`Assoc [])))

(* the transport of a helper script in a fresh directory *)
let process_helper ?(getenv = fun _ -> None) ?(name = "helper") body f =
  let dir = Filename.temp_dir "history-process-" "" in
  Fun.protect ~finally:(fun () -> rm_rf dir) @@ fun () ->
  let helper = Filename.concat dir name in
  Out_channel.with_open_bin helper (fun oc -> Out_channel.output_string oc ("#!/bin/sh\n" ^ body));
  Unix.chmod helper 0o700;
  let module T = History_db_process.Make (struct
    let command = if name = "helper" then helper else name
    let config = { History_db_local.database = Filename.concat dir "history.sqlite"; getenv }
  end) in
  f dir (module T : Mesh_history_db_sync.TRANSPORT)

let reply_field k = function
  | Ok (`Assoc l) -> (match List.assoc_opt k l with Some (`Int n) -> n | Some (`String s) -> String.length s | _ -> -1)
  | Ok _ | Error _ -> -2

let open_descriptors () =
  let dir = if Sys.file_exists "/proc/self/fd" then "/proc/self/fd" else "/dev/fd" in
  Array.length (Sys.readdir dir)

(* a helper that exits between exchanges: alive reaps it and closes both
   pipes, which the sync layer never stops before it starts the next one *)
let process_exit_closes_pipes () =
  process_helper "exit 0\n" @@ fun _ (module T) ->
  let before = open_descriptors () in
  match T.start () with
  | `No_helper | `Cannot_start _ -> Alcotest.fail "the helper starts"
  | `Started p ->
      let deadline = Unix.gettimeofday () +. 10. in
      while T.alive p && Unix.gettimeofday () < deadline do Unix.sleepf 0.02 done;
      Alcotest.(check bool) "gone" false (T.alive p);
      Alcotest.(check int) "no descriptor left" before (open_descriptors ())

(* a reply longer than a read, then a second line in the same write: the
   second is kept for the next exchange *)
let process_long_and_joined_lines () =
  process_helper
    {|read -r line
printf '{"ok":true,"pad":"'
i=0; while [ $i -lt 3000 ]; do printf '%0100d' 0; i=$((i + 1)); done
printf '"}\n{"ok":true,"n":2}\n'
read -r line
read -r line
printf '{"ok":true,"n":3}\n'
read -r line
|}
  @@ fun _ (module T) ->
  match T.start () with
  | `No_helper | `Cannot_start _ -> Alcotest.fail "the helper starts"
  | `Started p ->
      Alcotest.(check int) "the long line, whole" 300_000
        (reply_field "pad" (T.exchange p ~timeout:10. ~read:false (`Assoc [])));
      Alcotest.(check int) "the line written with it" 2
        (reply_field "n" (T.exchange p ~timeout:10. ~read:false (`Assoc [])));
      Alcotest.(check int) "then the next one" 3
        (reply_field "n" (T.exchange p ~timeout:10. ~read:false (`Assoc [])));
      T.stop p

(* MESH_HISTORY_CMD without a slash: the file of the working directory that
   enabled checked, not a program of PATH *)
let process_bare_name () =
  let name = "mesh-history-bare-test-helper" in
  let getenv = function "MESH_HISTORY_CMD" -> Some name | _ -> None in
  process_helper ~getenv ~name {|while read -r line; do printf '{"ok":true,"n":7}\n'; done
|}
  @@ fun dir (module T) ->
  let cwd = Sys.getcwd () in
  Sys.chdir dir;
  Fun.protect ~finally:(fun () -> Sys.chdir cwd) @@ fun () ->
  match T.start () with
  | `No_helper -> Alcotest.fail "the file of the working directory is executable"
  | `Cannot_start m -> Alcotest.fail ("started from PATH: " ^ m)
  | `Started p ->
      Alcotest.(check int) "it answers" 7 (reply_field "n" (T.exchange p ~timeout:5. ~read:false (`Assoc [])));
      T.stop p

(* pipes numbered at or above FD_SETSIZE (1024), which Unix.select refuses;
   skipped when the limit on open descriptors does not reach that far *)
let process_high_descriptors () =
  let fillers = ref [] in
  Fun.protect ~finally:(fun () -> List.iter Unix.close !fillers) @@ fun () ->
  let rec fill () =
    match Unix.openfile "/dev/null" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
    | fd ->
        fillers := fd :: !fillers;
        if (Obj.magic fd : int) < 1100 then fill () else true
    | exception Unix.Unix_error (Unix.EMFILE, _, _) -> false
  in
  if not (fill ()) then print_endline "skipped: the descriptor limit is below 1100"
  else
    process_helper {|while read -r line; do printf '{"ok":true,"n":5}\n'; done
|}
    @@ fun _ (module T) ->
    match T.start () with
    | `No_helper | `Cannot_start _ -> Alcotest.fail "the helper starts"
    | `Started p ->
        Alcotest.(check int) "it answers" 5 (reply_field "n" (T.exchange p ~timeout:5. ~read:false (`Assoc [])));
        T.stop p

let () =
  Alcotest.run "front_history"
    [
      ( "owner",
        [
          Alcotest.test_case "SID_RE" `Quick sid_rule;
          Alcotest.test_case "scan and requests" `Quick (scan_and_requests false);
          Alcotest.test_case "scan and requests, with the database" `Quick
            (scan_and_requests true);
          Alcotest.test_case "a slow store read holds no guard" `Quick slow_store;
          Alcotest.test_case "nothing before start" `Quick not_started;
          Alcotest.test_case "literal search" `Quick literal_search;
          Alcotest.test_case "database switch" `Quick local_database_switch;
          Alcotest.test_case "MESH_HISTORY_CMD helper" `Quick process_transport;
          Alcotest.test_case "helper gone: pipes closed" `Quick process_exit_closes_pipes;
          Alcotest.test_case "long and joined reply lines" `Quick process_long_and_joined_lines;
          Alcotest.test_case "helper named without a slash" `Quick process_bare_name;
          Alcotest.test_case "descriptors above FD_SETSIZE" `Quick process_high_descriptors;
        ] );
    ]
