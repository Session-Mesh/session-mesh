(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Generation_cache = struct
  type key = { ino : int; mtime : float; size : int64 }

  type t = {
    path : string;
    warn : string -> unit;
    read : warn:(string -> unit) -> string -> (Mesh_generation.t, string) result;
    mutable seen : key option;
    mutable value : Mesh_generation.t option;
  }

  let create ?(read = Mesh_generation.read) ~warn path =
    { path; warn; read; seen = None; value = None }

  let key path =
    match Unix.LargeFile.stat path with
    | st -> Some { ino = st.st_ino; mtime = st.st_mtime; size = st.st_size }
    | exception Unix.Unix_error (_, _, _) -> None

  let current t =
    let k = key t.path in
    match (k, t.seen, t.value) with
    | Some k, Some seen, Some value when k = seen -> Ok value
    | (Some _ | None), _, _ -> (
        match t.read ~warn:t.warn t.path with
        | Error _ as e ->
            t.seen <- None;
            t.value <- None;
            e
        | Ok value ->
            (* The key taken before the read: a file replaced during the read
               (logout-all) differs from it, so the next request reads again.
               A stat after the read would file the old value under the new
               file's key. *)
            t.value <- Some value;
            t.seen <- k;
            Ok value)

  let bump t =
    t.seen <- None;
    t.value <- None;
    Mesh_generation.bump ~warn:t.warn t.path
end

type t = { token : Master_token.t; generation : Generation_cache.t }

let create token generation = { token; generation }

let cookie_value t =
  Result.map
    (Master_token.cookie_value t.token)
    (Generation_cache.current t.generation)

let prove t request =
  let by_cookie =
    match Owner_cookie.find request with
    | Owner_cookie.Absent | Owner_cookie.Ambiguous -> false
    | Owner_cookie.Value candidate -> (
        match cookie_value t with
        | Error _ -> false
        | Ok secret -> Master_token.secret_matches ~candidate secret)
  in
  if by_cookie then
    Some
      (Auth.Browser_session
         {
           authorization_header =
             Request_view.has_header request "authorization";
         })
  else
    match Request_view.header request "authorization" with
    | Request_view.One value when String.starts_with ~prefix:"Bearer " value ->
        let candidate = String.sub value 7 (String.length value - 7) in
        if Master_token.matches t.token candidate then Some Auth.Machine_bearer
        else None
    | Request_view.One _ | Request_view.Absent | Request_view.Many -> None

type sign_in_proof = string

let sign_in t ~scheme candidate =
  if not (Master_token.matches t.token candidate) then Error `Refused
  else
    match cookie_value t with
    | Error _ -> Error `Refused
    | Ok value ->
        let secure =
          match scheme with
          | Request_view.Https -> "; Secure"
          | Request_view.Http -> ""
        in
        Ok
          [ Owner_cookie.name ^ "=" ^ value
         ^ "; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict" ^ secure ]

let sign_out_cookies =
  [ Owner_cookie.name ^ "=\"\"; expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Path=/" ]

let revoke_browser_sessions t =
  match Generation_cache.bump t.generation with
  | Ok _ -> Ok ()
  | Error message -> Error (`Revocation_failed message)
