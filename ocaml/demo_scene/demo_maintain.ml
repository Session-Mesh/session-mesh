(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids
module Store = Demo_store.Make (Demo_file_backend)

let usage =
  "usage: mesh_demo_maintain_main list\n\
  \       mesh_demo_maintain_main delete --name NAME --created TIMESTAMP --expected-current VERSION\n\
  \                              [--expected-catalog DIGEST] --confirm-delete"

type env = {
  conf_dir : string;
  sessions : unit -> Yojson.Safe.t list option;
  out : string -> unit;
  err : string -> unit;
}

type delete_args = {
  name : string;
  created : float;
  expected_current : int;
  expected_catalog : string option;
}

exception Usage of string

(* The command line as the script's argparse read it: [--name], [--created],
   [--expected-current] and [--confirm-delete] are required, [--expected-catalog]
   is optional, an option takes its value as the next argument or after [=], a
   repeated option keeps its last value, and anything else is a usage error. *)
(* Numbers are written in decimal: [float_of_string_opt] and [int_of_string_opt] also read hexadecimal, octal, binary
   and underscore-separated forms, which the script refused (underscores it accepted; refusing them is stricter). *)
let decimal_only text =
  let text = String.trim text in
  let text = if text <> "" && (text.[0] = '+' || text.[0] = '-') then String.sub text 1 (String.length text - 1) else text in
  let lower = String.lowercase_ascii text in
  let prefixed p = String.length lower >= 2 && String.sub lower 0 2 = p in
  (not (String.contains text '_')) && not (prefixed "0x" || prefixed "0o" || prefixed "0b" || prefixed "0u")

let parse_delete args =
  let values = Hashtbl.create 8 and confirmed = ref false in
  let take key rest k =
    match rest with
    | value :: rest' ->
        Hashtbl.replace values key value;
        k rest'
    | [] -> raise (Usage ("argument " ^ key ^ ": expected one argument"))
  in
  let rec go = function
    | [] -> ()
    | "--confirm-delete" :: rest ->
        confirmed := true;
        go rest
    | (("--name" | "--created" | "--expected-current" | "--expected-catalog") as key) :: rest -> take key rest go
    | arg :: rest when String.length arg > 2 && String.sub arg 0 2 = "--" && String.contains arg '=' -> (
        let i = String.index arg '=' in
        let key = String.sub arg 0 i and value = String.sub arg (i + 1) (String.length arg - i - 1) in
        match key with
        | "--name" | "--created" | "--expected-current" | "--expected-catalog" ->
            Hashtbl.replace values key value;
            go rest
        | _ -> raise (Usage ("unrecognized arguments: " ^ arg)))
    | arg :: _ -> raise (Usage ("unrecognized arguments: " ^ arg))
  in
  go args;
  let required key = match Hashtbl.find_opt values key with Some v -> v | None -> raise (Usage ("the following arguments are required: " ^ key)) in
  let name = required "--name" and created = required "--created" and current = required "--expected-current" in
  if not !confirmed then raise (Usage "the following arguments are required: --confirm-delete");
  let created =
    match if decimal_only created then float_of_string_opt (String.trim created) else None with
    | Some f -> f
    | None -> raise (Usage ("argument --created: invalid float value: " ^ created))
  in
  let expected_current =
    match if decimal_only current then int_of_string_opt (String.trim current) else None with
    | Some i -> i
    | None -> raise (Usage ("argument --expected-current: invalid int value: " ^ current))
  in
  { name; created; expected_current; expected_catalog = Hashtbl.find_opt values "--expected-catalog" }

(* [json.dumps(rows, ensure_ascii=False, indent=2)] of the archive rows. *)
let render_archives = function
  | [] -> "[]\n"
  | rows ->
      let row archive =
        match Demo_call.Response.archive archive with
        | `Assoc fields ->
            let field (key, value) = Printf.sprintf "    %s: %s" (Yojson.Safe.to_string (`String key)) (Yojson.Safe.to_string value) in
            "  {\n" ^ String.concat ",\n" (List.map field fields) ^ "\n  }"
        | _ -> assert false
      in
      "[\n" ^ String.concat ",\n" (List.map row rows) ^ "\n]\n"

let fail env message =
  env.err ("mesh_demo_maintain_main: " ^ message);
  1

let backend env =
  match Store_path.of_string (Filename.concat env.conf_dir "demo-scenes.json") with
  | Some path -> Ok (Demo_file_backend.of_scenes_path path)
  | None -> Error "the configuration directory is not absolute"

let list env =
  match backend env with
  | Error message -> fail env message
  | Ok backend -> (
      match Store.archives backend with
      | Ok rows ->
          env.out (render_archives rows);
          0
      | Error e -> fail env (Demo_store.error_message e))

let delete env (a : delete_args) =
  match backend env with
  | Error message -> fail env message
  | Ok backend -> (
      let invalid () = fail env "Invalid demo identity" in
      let identity =
        match (Name.of_string a.name, Created.of_float a.created, Revision.of_int a.expected_current) with
        | Some name, Some created, Some current -> Some (name, created, current)
        | _ -> None
      in
      let digest =
        match a.expected_catalog with
        | None -> Ok None
        | Some text -> ( match Demo_store.Digest.of_string text with Some d -> Ok (Some d) | None -> Error ())
      in
      match (identity, digest) with
      | None, _ | _, Error () -> invalid ()
      | Some (name, created, expected_current), Ok expected_catalog -> (
          (* Fail closed when the host cannot be asked: with no list, an active session cannot be told from an
             inactive one. *)
          match env.sessions () with
          | None -> fail env "Session list unavailable"
          | Some rows -> (
              let live = Demo_call.live_of_rows rows in
              match Store.delete_archive backend live ~name ~created ~expected_current ~expected_catalog with
              | Ok kind ->
                  env.out
                    (Printf.sprintf
                       "Archive %s deleted: exact incarnation and revision confirmed. Run list again to check the other archives of this incarnation.\n"
                       (match kind with `Catalog -> "catalog" | `Legacy -> "legacy"));
                  0
              | Error e -> fail env (Demo_store.error_message e))))

let run env args =
  match args with
  | [ "list" ] -> list env
  | "delete" :: rest -> (
      match parse_delete rest with
      | a -> delete env a
      | exception Usage message ->
          env.err usage;
          env.err ("mesh_demo_maintain_main: error: " ^ message);
          2)
  | _ ->
      env.err usage;
      env.err "mesh_demo_maintain_main: error: expected list or delete";
      2
