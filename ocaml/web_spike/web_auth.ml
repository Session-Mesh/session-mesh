(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Web_types

type unauthenticated = |
type owner = |
type agent = |

(* The index is set only by the functions below; an agent request carries its
   session, so reading it needs no check. *)
type _ request =
  | Unauthenticated : Http.Request.t -> unauthenticated request
  | Owner : Http.Request.t -> owner request
  | Agent : Http.Request.t * Session_name.t -> agent request

let of_http http = Unauthenticated http

let http : type a. a request -> Http.Request.t = function
  | Unauthenticated h | Owner h | Agent (h, _) -> h

let headers r = Http.Request.headers (http r)
let cookie_name = "mesh_auth"

let cookie headers =
  Http.Header.get_multi headers "cookie"
  |> List.concat_map (String.split_on_char ';')
  |> List.find_map (fun part ->
      match String.index_opt part '=' with
      | Some i when String.trim (String.sub part 0 i) = cookie_name ->
          Some
            (String.trim (String.sub part (i + 1) (String.length part - i - 1)))
      | Some _ | None -> None)

let scheme value prefix =
  let n = String.length prefix in
  if String.length value > n && String.sub value 0 n = prefix then
    Some (String.sub value n (String.length value - n))
  else None

let authorization r = Http.Header.get (headers r) "authorization"

let owner_credential token generation r =
  let by_cookie =
    match cookie (headers r) with
    | Some value ->
        Eqaf.equal value (Cookie_generation.cookie_value token generation)
    | None -> false
  in
  by_cookie
  ||
  match Option.bind (authorization r) (fun v -> scheme v "Bearer ") with
  | Some candidate -> Master_token.matches token candidate
  | None -> false

let is_session_request r =
  Option.is_some
    (Option.bind (authorization r) (fun v -> scheme v "MeshSession "))

let as_owner token generation r =
  if (not (is_session_request r)) && owner_credential token generation r then
    Ok (Owner (http r))
  else Error `No_owner_credential

module Owner_admission = struct
  type credential = {
    token : Master_token.t;
    generation : unit -> Cookie_generation.t;
    request : owner request;
  }

  type proof = Rechecked

  let recheck { token; generation; request } =
    if owner_credential token (generation ()) request then Ok Rechecked
    else Error `Revoked
end

let as_agent token r =
  match Option.bind (authorization r) (fun v -> scheme v "MeshSession ") with
  | None -> Error `No_session_credential
  | Some claim -> (
      match
        Mesh_wire.verify_session_token
          ~master_token:(Master_token.to_secret token)
          claim
      with
      | None -> Error `No_session_credential
      | Some (name, _nonce) -> (
          match Session_name.of_string name with
          | Ok session -> Ok (Agent (http r, session))
          | Error `Invalid_session_name -> Error `No_session_credential))

let agent_session (Agent (_, session)) = session

let same_origin r =
  match Http.Header.get (headers r) "origin" with
  | None | Some "" -> true
  | Some origin -> (
      match Http.Header.get (headers r) "host" with
      | None -> false
      | Some host ->
          String.lowercase_ascii origin
          = String.lowercase_ascii ("http://" ^ host))
