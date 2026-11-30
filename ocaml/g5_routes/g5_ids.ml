(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let in_class f s = String.length s > 0 && String.for_all f s

module Account_id = struct
  type t = string

  let ok c = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '-'

  let of_string s =
    if String.length s <= 32 && in_class ok s then Some s else None
end

module Profile_id = struct
  type t = string

  let of_string s =
    match Account_id.of_string s with
    | Some _ when s <> "default" -> Some s
    | _ -> None

  let account s = s
end

module Digest = struct
  type t = string

  let of_string s =
    if
      String.length s = 64
      && String.for_all
           (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
           s
    then Some s
    else None
end

module Folder = struct
  type t = string

  let ok c =
    (c >= 'A' && c <= 'Z')
    || (c >= 'a' && c <= 'z')
    || (c >= '0' && c <= '9')
    || c = '.' || c = '_' || c = '+' || c = '@' || c = '/' || c = '-'

  let of_string s =
    let n = String.length s in
    if n >= 2 && n <= 1024 && s.[0] = '/' && String.for_all ok s then Some s
    else None
end

module Backend = struct
  type t = Claude | Codex | Opencode_v2 | Pi

  let of_string = function
    | "claude" -> Some Claude
    | "codex" -> Some Codex
    | "opencode-v2" -> Some Opencode_v2
    | "pi" -> Some Pi
    | _ -> None

  let to_string = function
    | Claude -> "claude"
    | Codex -> "codex"
    | Opencode_v2 -> "opencode-v2"
    | Pi -> "pi"

  let all = [ Claude; Codex; Opencode_v2; Pi ]
end

module Confirmation = struct
  type t = Ask | Skip

  let of_string = function "ask" -> Some Ask | "skip" -> Some Skip | _ -> None
end
