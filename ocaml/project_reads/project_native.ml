(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Pyjson.json

let hex = function '0' .. '9' | 'a' .. 'f' -> true | _ -> false
let ident_char = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false

module Identifier = struct
  type t = string

  let of_string s = if Pyjson.is_ascii_set ident_char ~min:1 ~max:80 s then Some s else None
  let of_json = function `String s -> of_string s | _ -> None
end

module Boot = struct
  type t = string

  let of_json = function
    | `String s when Pyjson.is_ascii_set hex ~min:64 ~max:64 s -> Some s
    | _ -> None
end

module Revision = struct
  type t = string

  let of_json = function
    | `String s
      when String.length s = 69
           && String.sub s 0 5 = "cfg1_"
           && Pyjson.is_ascii_set hex ~min:64 ~max:64 (String.sub s 5 64) ->
        Some s
    | _ -> None
end

module Slug = struct
  type t = string

  let of_string s =
    let part_ok p = p <> "" && String.for_all (function 'a' .. 'z' | '0' .. '9' -> true | _ -> false) p in
    if List.for_all part_ok (String.split_on_char '-' s) then Some s else None
end

module Token = struct
  type t = string

  let of_json ~max = function
    | `String s when Pyjson.is_ascii_set ident_char ~min:1 ~max s -> Some s
    | _ -> None
end

type context = {
  boot : Boot.t;
  machine_id : Identifier.t;
  project_id : Identifier.t;
  source_id : Identifier.t;
  revision : Revision.t;
}

let context_of_object obj =
  let field key = Option.value (Pyjson.get obj key) ~default:`Null in
  match
    ( Identifier.of_json (field "machine_id"),
      Identifier.of_json (field "project_id"),
      Identifier.of_json (field "source_id"),
      Boot.of_json (field "boot"),
      Revision.of_json (field "revision") )
  with
  | Some machine_id, Some project_id, Some source_id, Some boot, Some revision ->
      Some { boot; machine_id; project_id; source_id; revision }
  | _ -> None

let context_fields c =
  [
    ("boot", `String c.boot);
    ("machine_id", `String c.machine_id);
    ("project_id", `String c.project_id);
    ("source_id", `String c.source_id);
    ("revision", `String c.revision);
  ]

type host_error = { http_status : int; text : string }
type host = json -> (json, host_error) result

exception Refuse of Refusal.t
exception Http_failure of host_error

let settings host c target =
  let request =
    `Assoc
      [
        ("version", `Int 1);
        ("op", `String "project_read");
        ("project_id", `String c.project_id);
        ("settings", target);
      ]
  in
  let reply = match host request with Ok r -> r | Error e -> raise (Http_failure e) in
  let get key = Pyjson.get_or_null reply key in
  let refuse status code = raise (Refuse (Refusal.v status code)) in
  if
    (not (Pyjson.is_object reply))
    || not
         (Pyjson.equal (get "kind") (`String "mesh-project-reply")
         && Pyjson.is_one (get "version")
         && Pyjson.equal (get "op") (`String "project_read"))
  then refuse Unavailable Native_unavailable;
  if not (Pyjson.equal (get "status") (`String "ok")) then refuse Refused Native_refused;
  let differs key expected = not (Pyjson.equal (get key) (`String expected)) in
  if
    differs "boot" c.boot || differs "machine_id" c.machine_id || differs "revision" c.revision
    || not (Pyjson.equal (Pyjson.get_or_null (Pyjson.get_obj_default reply "project") "id") (`String c.project_id))
  then refuse Stale Context_changed;
  Pyjson.get_obj_default reply "observation_settings"
