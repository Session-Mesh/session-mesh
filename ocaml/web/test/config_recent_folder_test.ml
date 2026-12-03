(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let mkdir parent name =
  let path = Filename.concat parent name in
  Unix.mkdir path 0o700;
  path

let write path text =
  Out_channel.with_open_bin path (fun oc -> Out_channel.output_string oc text)

let read path = In_channel.with_open_bin path In_channel.input_all
let get = function Ok value -> value | Error message -> Alcotest.fail message

let recent_folder () =
  Eio_main.run @@ fun env ->
  let temp = Filename.temp_dir "record-recent-" "" |> Unix.realpath in
  Fun.protect
    ~finally:(fun () -> Eio.Path.(rmtree (Eio.Stdenv.fs env / temp)))
  @@ fun () ->
  let conf = mkdir temp "conf" in
  let home = mkdir temp "home" in
  let work = mkdir home "work" in
  let previous = mkdir work "previous" in
  let selected = mkdir work "selected" in
  let protected = mkdir work "protected" in
  let outside = mkdir home "outside" in
  let link = Filename.concat work "link" in
  Unix.symlink selected link;
  let launch = Filename.concat conf "launch.json" in
  let settings = Filename.concat conf Launch_settings.runner_settings_file in
  Yojson.Safe.to_file launch
    (`Assoc
       [ ("v", `Int 1); ("workspace_roots", `List [ `String work ]);
         ("enabled_agents", `List [ `String "claude" ]) ]);
  write (Filename.concat conf "token") (String.make 64 'a' ^ "\n");
  let getenv = function
    | "HOME" -> Some home
    | "MESH_LAUNCH_SETTINGS" -> Some launch
    | _ -> None
  in
  Yojson.Safe.to_file settings
    (`Assoc [ ("v", `Int 1); ("recent_folders", `List [ `String previous ]);
              ("operator_name", `String "Synthetic") ]);
  Eio.Switch.run @@ fun sw ->
  let hub = get (Config_routes.hub_of_environment ~conf_dir:conf ~getenv) in
  Front_config.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_config.shutdown hub) @@ fun () ->
  let accounts =
    View_accounts.create ~hub ~history:Read_only ~conf_dir:conf
      ~list_accounts:(fun () -> View_accounts.Helper_unavailable) ~apply:ignore
      ~sleep:ignore ~log:ignore
  in
  let routes =
    get
      (Config_routes.of_environment ~hub ~accounts ~conf_dir:conf ~getenv
         ~proxy_trust:Mesh_server_auth.Origin.Keep_host_proxies_only
         ~deny:(fun () -> [ protected ]) ())
  in
  let record = Config_routes.record_recent_folder routes in
  let check_folders label expected =
    let json = Yojson.Safe.from_file settings in
    let open Yojson.Safe.Util in
    Alcotest.(check (list string)) label expected
      (json |> member "recent_folders" |> to_list |> List.map to_string);
    Alcotest.(check string) "operator setting preserved" "Synthetic"
      (json |> member "operator_name" |> to_string)
  in
  record link;
  check_folders "the resolved folder comes first" [ selected; previous ];
  let valid = read settings in
  record outside;
  record protected;
  Alcotest.(check string) "excluded folders leave settings untouched" valid
    (read settings);
  let malformed = "{invalid settings" in
  write settings malformed;
  record selected;
  Alcotest.(check string) "malformed settings are preserved" malformed
    (read settings);
  write settings valid;
  record previous;
  check_folders "the next recording succeeds" [ previous; selected ]

let () =
  Alcotest.run "config_recent_folder"
    [ ("launch effect", [ Alcotest.test_case "persist an allowed folder" `Quick recent_folder ]) ]
