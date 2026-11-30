(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t

type cookie =
  | Set of {
      name : string;
      value : string;
      max_age : int;
      path : string;
      secure : bool;
      http_only : bool;
      same_site_strict : bool;
    }
  | Delete of { name : string; path : string }

type body = Json of tree | Raw_json of string | Text of string

type reply = {
  status : int;
  body : body;
  no_store : bool;
  retry_after : int option;
  cookie : cookie option;
}

let json ?(status = 200) t =
  { status; body = Json t; no_store = true; retry_after = None; cookie = None }

let reason = function
  | 400 -> "Bad Request"
  | 401 -> "Unauthorized"
  | 403 -> "Forbidden"
  | 409 -> "Conflict"
  | 413 -> "Request Entity Too Large"
  | 415 -> "Unsupported Media Type"
  | 503 -> "Service Unavailable"
  | _ -> "Error"

let exn ?text status =
  let text =
    match text with
    | Some t -> t
    | None -> Printf.sprintf "%d: %s" status (reason status)
  in
  { status; body = Text text; no_store = false; retry_after = None; cookie = None }

let request_too_large ~limit ~actual =
  exn 413
    ~text:
      (Printf.sprintf "Maximum request body size %d exceeded, actual body size %d"
         limit actual)

let content_type = function
  | None -> "application/octet-stream"
  | Some raw -> (
      let main =
        match String.index_opt raw ';' with
        | Some i -> String.sub raw 0 i
        | None -> raw
      in
      let main = String.lowercase_ascii (String.trim main) in
      match String.split_on_char '/' main with
      | [ a; b ] when a <> "" && b <> "" -> main
      | _ -> "text/plain")

let secret_matches (candidate : tree) secret =
  match candidate with
  | `String c when c <> "" && secret <> "" ->
      String.length c = String.length secret && Eqaf.equal c secret
  | _ -> false

let shlex_quote s =
  let safe c =
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
    || String.contains "_@%+=:,./-" c
  in
  if s = "" then "''"
  else if String.for_all safe s then s
  else
    let b = Buffer.create (String.length s + 2) in
    Buffer.add_char b '\'';
    String.iter
      (fun c -> if c = '\'' then Buffer.add_string b "'\"'\"'" else Buffer.add_char b c)
      s;
    Buffer.add_char b '\'';
    Buffer.contents b
