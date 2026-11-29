(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* One JSON case per input line, one JSON result per output line, in the
   shape the Python driver of tests/launch-settings-parity.test.ts prints:
   {"ok": ...} or {"error": {"type": ..., "message": ...}}, encoded with sorted
   keys and ASCII escapes. A case whose JSON input the strict decoder refuses
   gives {"strict_refused": true}. *)

module J = Launch_json
module S = Launch_settings

let field name = function J.Object f -> List.assoc_opt name f | _ -> None

let str name case =
  match field name case with
  | Some (J.String s) -> s
  | _ -> failwith ("missing " ^ name)

let str_opt name case =
  match field name case with Some (J.String s) -> Some s | _ -> None

let list name case = match field name case with Some (J.List l) -> l | _ -> []

let unhex h =
  String.init
    (String.length h / 2)
    (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))

exception Strict

let decoded text =
  match J.decode text with Ok v -> v | Error _ -> raise Strict

let error e =
  let kind =
    match e with
    | S.Invalid _ -> "invalid"
    | S.Other_runner_version _ -> "other_version"
    | S.Conflict c -> "conflict:" ^ S.conflict_code c
    | S.Os_error _ -> "os"
    | S.Symlink_loop _ | S.Symlinks_too_deep -> "runtime"
  in
  J.Object
    [
      ( "error",
        J.Object
          (("type", J.String kind)
          ::
          (match e with
          | S.Os_error _ -> []
          | _ -> [ ("message", J.String (S.message e)) ])) );
    ]

let ok v = J.Object [ ("ok", v) ]
let nullable f = function None -> J.Null | Some x -> f x

let settings_result (t, revision) =
  J.Object
    [
      ("doctor", J.String (S.doctor t));
      ("source", nullable (fun s -> J.String s) (S.source t));
      ("revision", nullable (fun r -> J.String (S.revision_hex r)) revision);
    ]

let options_result (options, revision) =
  J.Object
    [
      ( "options",
        J.List
          (List.map
             (fun (k, tokens) ->
               J.List
                 [
                   J.String (Launch_agent.Preset.to_string k);
                   J.List (List.map (fun s -> J.String s) tokens);
                 ])
             options) );
      ("revision", nullable (fun r -> J.String (S.revision_hex r)) revision);
    ]

let result f = match f () with Ok v -> ok v | Error e -> error e
let env_of case name = if name = S.env_name then str_opt "env" case else None

let strings name case =
  List.filter_map (function J.String s -> Some s | _ -> None) (list name case)

let run case =
  let home () = str "home" case in
  match str "op" case with
  | "parse" ->
      let value = decoded (str "text" case) in
      result (fun () ->
          Result.map
            (fun t -> settings_result (t, None))
            (S.parse ~home:(home ()) value))
  | "load" ->
      result (fun () ->
          Result.map settings_result
            (S.load_with_revision ~env:(env_of case) ~home:(home ())))
  | "defaults" -> result (fun () -> S.defaults ~home:(home ()))
  | "validate" ->
      let agents = decoded (str "agents" case)
      and roots = decoded (str "roots" case) in
      result (fun () ->
          Result.map
            (fun t -> settings_result (t, None))
            (S.validate_update ~home:(home ()) ~deny:(strings "deny" case)
               ~agents ~roots))
  | "write_update" ->
      let agents = decoded (str "agents" case)
      and roots = decoded (str "roots" case) in
      let applied =
        match str_opt "applied" case with
        | None -> None
        | Some "current" -> (
            (* the revision of the file as set up *)
            match str_opt "env" case with
            | Some p -> (
                try
                  let ic = open_in_bin p in
                  let s = really_input_string ic (in_channel_length ic) in
                  close_in ic;
                  Some (S.revision_of s)
                with Sys_error _ -> Some (S.revision_of ""))
            | None -> Some (S.revision_of ""))
        | Some other -> Some (S.revision_of other)
      in
      let expected =
        match (str "expected" case, applied) with
        | "applied", Some r -> S.revision_hex r
        | e, _ -> e
      in
      result (fun () ->
          Result.map
            (fun (t, r) -> settings_result (t, Some r))
            (S.write_update ~env:(env_of case) ~home:(home ())
               ~deny:(strings "deny" case) ~agents ~roots ~expected ~applied))
  | "allows" ->
      (* Python builds the list in order and stops at the first exception *)
      result (fun () ->
          Result.bind
            (S.load_from_env ~env:(env_of case) ~home:(home ()))
            (fun t ->
              Result.map
                (fun l -> J.List (List.map (fun b -> J.Bool b) l))
                (List.fold_left
                   (fun acc c ->
                     Result.bind acc (fun l ->
                         Result.map (fun b -> b :: l) (S.allows_cwd t c)))
                   (Ok []) (strings "cwds" case)
                |> Result.map List.rev)))
  | "plain_folder" -> ok (J.Bool (S.plain_folder (unhex (str "hex" case))))
  | "add_recent" ->
      let folders = List.map unhex (strings "folders" case) in
      let newest = field "newest" case = Some (J.Bool true) in
      result (fun () ->
          Result.map
            (fun l -> J.List (List.map (fun s -> J.String s) l))
            (S.add_recent_folders (str "file" case) folders ~newest))
  | "options_load" ->
      result (fun () ->
          Result.map options_result (S.load_agent_options (str "file" case)))
  | "options_write" ->
      let changes =
        List.map
          (function
            | J.List [ J.String k; J.List tokens ] ->
                ( Option.get (Launch_agent.Preset.of_string k),
                  List.map
                    (function J.String s -> s | _ -> assert false)
                    tokens )
            | _ -> assert false)
          (list "changes" case)
      in
      let expected =
        match str_opt "expected" case with
        | Some "current" -> (
            match S.load_agent_options (str "file" case) with
            | Ok (_, r) -> Option.map S.revision_hex r
            | Error _ -> None)
        | e -> e
      in
      result (fun () ->
          Result.map
            (fun (o, r) -> options_result (o, Some r))
            (S.write_agent_options (str "file" case) ~changes ~expected))
  | "revision" ->
      ok (J.String (S.revision_hex (S.revision_of (unhex (str "hex" case)))))
  | "repr" -> ok (J.String (S.python_repr (unhex (str "hex" case))))
  | "str" -> ok (J.String (S.python_str (decoded (str "text" case))))
  | "hidden_all" ->
      let hidden = ref [] in
      for c = 0x10FFFF downto 0 do
        if c < 0xD800 || c > 0xDFFF then (
          let b = Buffer.create 5 in
          Buffer.add_char b '/';
          Buffer.add_utf_8_uchar b (Uchar.of_int c);
          if not (S.plain_folder (Buffer.contents b)) then
            hidden := J.Int c :: !hidden)
      done;
      ok (J.List !hidden)
  | "unprintable_all" ->
      (* the code points repr(chr(c)) escapes *)
      let escaped = ref [] in
      for c = 0x10FFFF downto 0 do
        if c < 0xD800 || c > 0xDFFF then (
          let b = Buffer.create 4 in
          Buffer.add_utf_8_uchar b (Uchar.of_int c);
          let s = Buffer.contents b in
          if S.python_repr s <> "'" ^ s ^ "'" then
            escaped := J.Int c :: !escaped)
      done;
      ok (J.List !escaped)
  | op -> failwith ("unknown op " ^ op)

let () =
  try
    while true do
      let line = input_line stdin in
      let out =
        match J.decode line with
        | Error _ -> failwith "bad case line"
        | Ok case -> (
            try run case
            with Strict -> J.Object [ ("strict_refused", J.Bool true) ])
      in
      print_string (J.encode ~sort_keys:true ~ensure_ascii:true J.Compact out);
      print_char '\n'
    done
  with End_of_file -> ()
