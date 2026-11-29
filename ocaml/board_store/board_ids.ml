(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Name = struct
  type t = string

  let of_string s = if String.is_valid_utf_8 s then Some s else None
  let to_string s = s
  let equal = String.equal
end

module Finite = struct
  let of_float f = if Float.is_finite f then Some f else None
end

module Created = struct
  type t = float

  let of_float = Finite.of_float
  let to_float f = f
  let equal = Float.equal
end

module Instant = struct
  type t = float

  let of_float = Finite.of_float
  let to_float f = f
end

module Revision = struct
  type t = int

  let zero = 0
  let of_int i = if i >= 0 then Some i else None
  let to_int i = i
  let equal = Int.equal

  module Expected = struct
    type nonrec t = t

    let of_revision r = r
  end

  let advance expected ~current = if Int.equal expected current then Ok (current + 1) else Error `Stale
end

module Writer = struct
  type t = Owner | Mcp_session

  let of_string = function "owner" -> Some Owner | "mcp-session" -> Some Mcp_session | _ -> None
end

module Provenance = struct
  type t = Written_by of Writer.t | Legacy_unknown

  let to_string = function
    | Written_by Writer.Owner -> "owner"
    | Written_by Writer.Mcp_session -> "mcp-session"
    | Legacy_unknown -> "legacy-unknown"

  let of_string = function
    | "legacy-unknown" -> Some Legacy_unknown
    | s -> Option.map (fun w -> Written_by w) (Writer.of_string s)
end

module Store_path = struct
  type t = string

  let of_string s =
    if
      String.length s > 0 && s.[0] = '/'
      && (not (String.contains s '\000'))
      && not (List.mem ".." (String.split_on_char '/' s))
    then Some s
    else None

  let to_string s = s
  let lock_file s = s ^ ".lock"
  let corrupt_copy s n = Printf.sprintf "%s.corrupt-%Ld" s n
end
