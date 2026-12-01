(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The configuration owner: its lifecycle, the elevation window on an injected
   monotonic clock (the boundaries server.py's clock cannot be moved to), and
   the write lock. *)

module C = G5_config_route

let now = ref 1000.

let hub () =
  Front_config.create
    { Front_config.mono = (fun () -> !now); log = ignore }
    ~launch:
      { Front_config.settings = Launch_settings.unconfigured; revision = None }
    ~options:{ Front_config.stored = []; revision = None; error = None }

let owner =
  match C.Owner.admit ~has_authorization:false ~has_cookie:true with
  | Ok o -> o
  | Error _ -> assert false

let binding = C.Binding.of_cookie_value "cookie"
let secret = "s3cret-token-of-at-least-32-chars!!"

let elevate t ~nonce token =
  Front_config.call t
    (Front_config.Elevate
       {
         owner;
         binding;
         secret;
         nonce;
         https = false;
         body = [ ("token", `String token) ];
       })

let left t ?(binding = binding) cookie =
  Front_config.call t
    (Front_config.Seconds_left { binding; cookie = Some cookie })

let lifecycle () =
  let t = hub () in
  Alcotest.check_raises "before start" Front_config.Shut_down (fun () ->
      ignore (Front_config.call t Front_config.Launch));
  Eio_main.run @@ fun _ ->
  Eio.Switch.run @@ fun sw ->
  Front_config.start ~sw t;
  ignore (Front_config.call t Front_config.Launch);
  Front_config.shutdown t;
  Front_config.shutdown t;
  Alcotest.check_raises "after shutdown" Front_config.Shut_down (fun () ->
      ignore (Front_config.call t Front_config.Launch))

let window () =
  Eio_main.run @@ fun _ ->
  Eio.Switch.run @@ fun sw ->
  let t = hub () in
  Front_config.start ~sw t;
  now := 1000.;
  Alcotest.(check int) "granted" 200 (elevate t ~nonce:"n1" secret).status;
  now := 1000.5;
  Alcotest.(check int) "ceil of what is left" 600 (left t "n1");
  now := 1599.01;
  Alcotest.(check int) "under a second left" 1 (left t "n1");
  now := 1600.;
  Alcotest.(check int) "expiry <= now: gone" 0 (left t "n1");
  now := 2000.;
  ignore (elevate t ~nonce:"n2" secret);
  Alcotest.(check int)
    "another owner cookie" 0
    (left t ~binding:(C.Binding.of_cookie_value "other") "n2");
  Front_config.call t Front_config.Clear_elevations;
  Alcotest.(check int) "cleared by logout-all" 0 (left t "n2");
  (* five failures in 300 s, then 429 until the first is 300 s old *)
  for i = 1 to 5 do
    now := 3000. +. float_of_int i;
    Alcotest.(check int) "wrong token" 403 (elevate t ~nonce:"x" "wrong").status
  done;
  now := 3100.;
  let limited = elevate t ~nonce:"x" secret in
  Alcotest.(check int) "limited" 429 limited.status;
  Alcotest.(check (option int)) "retry after" (Some 201) limited.retry_after;
  now := 3301.;
  Alcotest.(check int)
    "the first failure left the window" 200
    (elevate t ~nonce:"n3" secret).status;
  Front_config.shutdown t

let lock () =
  Eio_main.run @@ fun _ ->
  Eio.Switch.run @@ fun sw ->
  let t = hub () in
  Front_config.start ~sw t;
  Alcotest.check_raises "the write's exception" Exit (fun () ->
      Front_config.with_write_lock t (fun () -> raise Exit));
  Alcotest.(check int)
    "the lock is usable again" 1
    (Front_config.with_write_lock t (fun () -> 1));
  let order = ref [] in
  Eio.Fiber.both
    (fun () ->
      Front_config.with_write_lock t (fun () ->
          Eio.Fiber.yield ();
          order := 1 :: !order))
    (fun () -> Front_config.with_write_lock t (fun () -> order := 2 :: !order));
  Alcotest.(check (list int)) "one writer at a time" [ 2; 1 ] !order;
  Front_config.shutdown t

let () =
  Alcotest.run "front_config"
    [
      ( "owner",
        [
          Alcotest.test_case "lifecycle" `Quick lifecycle;
          Alcotest.test_case "elevation window" `Quick window;
          Alcotest.test_case "write lock" `Quick lock;
        ] );
    ]
