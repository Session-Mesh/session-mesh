(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type peer = Loopback | Remote | Unix_socket
type scheme = Http | Https
type header_count = Absent | One of string | Many

type t = {
  meth : Http_method.t;
  target : Request_target.t;
  headers : (string * string) list;  (** names lower-cased *)
  peer : peer;
  scheme : scheme;
  host : string;
}

let values headers name =
  let name = String.lowercase_ascii name in
  List.filter_map
    (fun (n, v) -> if String.equal n name then Some v else None)
    headers

let count_of = function [] -> Absent | [ v ] -> One v | _ :: _ :: _ -> Many

let make ~meth ~target ~headers ~peer ~scheme =
  let headers =
    List.map (fun (n, v) -> (String.lowercase_ascii n, v)) headers
  in
  match count_of (values headers "host") with
  | Absent -> Error `Missing_host
  | Many -> Error `Duplicate_host
  | One host -> Ok { meth; target; headers; peer; scheme; host }

let meth t = t.meth
let target t = t.target
let path t = Request_target.path t.target
let peer t = t.peer
let scheme t = t.scheme
let host t = t.host
let header t name = count_of (values t.headers name)
let has_header t name = values t.headers name <> []
