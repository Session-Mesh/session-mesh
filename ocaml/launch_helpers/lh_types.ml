(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Abs_path = struct
  type t = string

  let of_string s =
    if String.length s = 0 || s.[0] <> '/' || String.contains s '\000' then None
    else Some (Launch_fs.pathlib_str s)

  let to_string t = t
  let ( / ) t name = Launch_fs.pathlib_str (t ^ "/" ^ name)
end

module Env = struct
  type t = (string * string) list

  let of_list l =
    List.fold_left
      (fun acc (k, v) ->
        if List.mem_assoc k acc then
          List.map (fun (k', v') -> if k' = k then (k', v) else (k', v')) acc
        else acc @ [ (k, v) ])
      [] l

  let to_list t = t
  let find t k = List.assoc_opt k t
end

module Port = struct
  type t = int

  let of_int n = if n >= 1 && n <= 65535 then Some n else None
  let to_string = string_of_int
end

module Shell_line = struct
  type t = string

  let unsafe_of_string s = s
end

module Server_name = struct
  type t = Board | Work | Notes

  let all = [ Board; Work; Notes ]
  let to_string = function Board -> "mesh-board" | Work -> "mesh-work" | Notes -> "mesh-notes"
end

type config = {
  install : Launch_install.t;
  conf_dir : Abs_path.t;
  port : Port.t;
  source_dir : Abs_path.t;
  pty_socket : Abs_path.t;
  linux : bool;
  process_env : Env.t;
  sys : Lh_sys.t;
}
