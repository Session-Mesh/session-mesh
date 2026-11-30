(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Helpers shared by the replay of the vectors. *)
open Yojson.Safe

let failures = ref 0
let checked = ref 0

let fail fmt =
  incr failures;
  Printf.ksprintf (fun s -> if !failures <= 20 then prerr_endline s) fmt

let rec canon : t -> t = function
  | `Assoc l ->
      `Assoc
        (List.sort
           (fun (a, _) (b, _) -> compare a b)
           (List.map (fun (k, v) -> (k, canon v)) l))
  | `List l -> `List (List.map canon l)
  | `Float f when Float.is_integer f && Float.abs f < 1e15 ->
      `Int (int_of_float f)
  | v -> v

let expect ~name ~case a b =
  incr checked;
  if canon a <> canon b then
    fail "%s case %d:\n  python: %s\n  ocaml:  %s" name case (to_string b)
      (to_string a)

let load name =
  let v = from_file ("vectors/" ^ name) in
  let cases = Util.(member "cases" v |> to_list)
  and expected = Util.(member "expected" v |> to_list) in
  List.combine cases expected

let str_opt k j = match Util.member k j with `String s -> Some s | _ -> None
let str k j = Option.value (str_opt k j) ~default:""
let bool_d k d j = match Util.member k j with `Bool b -> b | _ -> d
let int_of k j = match Util.member k j with `Int n -> n | _ -> 0

let norm_reply (r : G5_http.reply) : t =
  let body_text, is_json =
    match r.body with
    | G5_http.Json t -> (G5_json.dumps t, true)
    | Raw_json s -> (s, true)
    | Text s -> (s, false)
  in
  let cookie =
    match r.cookie with
    | None -> `Null
    | Some (Set c) ->
        `Assoc
          [
            ("name", `String c.name);
            ("value", `String c.value);
            ("max_age", `String (string_of_int c.max_age));
            ("path", `String c.path);
            ("secure", `Bool c.secure);
            ("httponly", `Bool c.http_only);
            ("samesite", `String (if c.same_site_strict then "Strict" else ""));
          ]
    | Some (Delete d) ->
        `Assoc
          [
            ("name", `String d.name);
            ("value", `String "");
            ("max_age", `String "0");
            ("path", `String d.path);
            ("secure", `Bool false);
            ("httponly", `Bool false);
            ("samesite", `String "");
          ]
  in
  `Assoc
    [
      ("status", `Int r.status);
      ("json", `Bool is_json);
      ("body", `String body_text);
      ("no_store", `Bool r.no_store);
      ( "retry_after",
        match r.retry_after with
        | Some n -> `String (string_of_int n)
        | None -> `Null );
      ("cookie", cookie);
    ]

let finish name =
  Printf.printf "%s: %d checks, %d differences\n" name !checked !failures;
  if !failures > 0 then exit 1
