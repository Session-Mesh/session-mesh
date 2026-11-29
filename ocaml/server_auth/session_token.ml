(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Session_name = struct
  type t = string

  let name_char = function
    | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true
    | _ -> false

  let of_string s =
    let n = String.length s in
    if n >= 1 && n <= 48 && String.for_all name_char s then Ok s
    else Error `Invalid_session_name

  let to_string t = t
  let equal = String.equal
end

module Nonce = struct
  type t = string

  let to_string t = t
end

type claim = { name : Session_name.t; nonce : Nonce.t }

let signed token text =
  match Master_token.session_token_signed token text with
  | None -> None
  | Some (name, nonce) -> (
      (* Mesh_wire has checked both shapes; the name check is repeated so the
         abstract type is only ever built by its own constructor. *)
      match Session_name.of_string name with
      | Ok name -> Some { name; nonce }
      | Error `Invalid_session_name -> None)

let claim_name c = c.name
let claim_nonce c = c.nonce

module Listed_session = struct
  type t = { name : string; nonce : string option; created : float option }

  let is_ascii s = String.for_all (fun c -> Char.code c < 128) s

  let make ~name ~nonce ~created =
    {
      name;
      nonce =
        (match nonce with
        | Some n when is_ascii n -> Some n
        | Some _ | None -> None);
      created =
        (match created with
        | Some f when Float.is_finite f -> Some f
        | Some _ | None -> None);
    }
end

type live = { session : Session_name.t; created : float; nonce : Nonce.t }

let live claim sessions =
  List.find_map
    (fun (s : Listed_session.t) ->
      match (s.nonce, s.created) with
      | Some recorded, Some created
        when String.equal s.name claim.name && Eqaf.equal recorded claim.nonce
        ->
          Some { session = claim.name; created; nonce = claim.nonce }
      | Some _, Some _ | None, _ | _, None -> None)
    sessions

let live_session l = l.session
let live_created l = l.created
let live_nonce l = l.nonce
