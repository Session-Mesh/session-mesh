(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Abs_path = struct
  type t = string

  let of_string s =
    if String.length s > 0 && s.[0] = '/' && not (String.contains s '\000') then
      Some s
    else None

  let to_string t = t
  let concat t name = Mesh_pycompat.path_join t name
  let equal = String.equal
end

module Nonce = struct
  type t = string

  let of_string s =
    if
      String.length s = 32
      && String.for_all
           (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
           s
    then Some s
    else None

  let to_string t = t
end

module Dir = struct
  type unchecked
  type private_dir
  type 'state t = Abs_path.t

  let unchecked p = p

  let check p =
    match Unix.lstat (Abs_path.to_string p) with
    | { Unix.st_kind = Unix.S_DIR; st_uid; st_perm; _ }
      when st_uid = Unix.getuid () && st_perm land 0o077 = 0 ->
        Some p
    | _ -> None
    | exception Unix.Unix_error _ -> None

  let path p = p
end

module Socket_path = struct
  type t = string

  let of_name dir name =
    let hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') in
    if
      String.length name = 25
      && String.sub name 20 5 = ".sock"
      && String.for_all hex (String.sub name 0 20)
    then
      let path = Abs_path.to_string (Abs_path.concat (Dir.path dir) name) in
      if String.length path > 103 then None else Some path
    else None

  let to_string t = t
end

module Setting = struct
  type t = Accept | Hold | Refuse

  let of_json = function
    | `String "accept" -> Some Accept
    | `String "hold" -> Some Hold
    | `String "refuse" -> Some Refuse
    | _ -> None
end

type source = Managed | Command_line | User | Project | Project_local

type refusal =
  | Unreadable of string
  | Unrecognised_value of source
  | Project_tightens of source
  | Setting_is of Setting.t
  | Bypass_without_accept
  | Moves_project_root

type verdict = Delivers_automatically | Typed_notice of refusal
