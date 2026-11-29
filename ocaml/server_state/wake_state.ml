(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_tracked = 1024
let state_file = "wake-lines.json"

type line_state = Sent | Confirmed | Unconfirmed
type incarnation = { name : string; created : float }
type entry = { id : string; at : float; state : line_state }
type directory = Private | Not_private

let classify ~is_directory ~owned_by_caller ~mode =
  if is_directory && owned_by_caller && mode land 0o077 = 0 then Private
  else Not_private

type stored = Missing | Unreadable | Object of Yojson.Safe.t

type t = {
  lines : (incarnation * entry) list; (* insertion order, like a Python dict *)
  doubt_before : float option;
  directory_lost : bool;
}

type save = Save | No_save

let empty = { lines = []; doubt_before = None; directory_lost = false }
let lines t = t.lines
let doubt_before t = t.doubt_before
let directory_lost t = t.directory_lost

(* number(): a finite int or float, not a bool. An integer that does not fit
   in 63 bits is refused (Python raises OverflowError on the largest ones). *)
let number = function
  | `Int n -> Some (float_of_int n)
  | `Float f when Float.is_finite f -> Some f
  | _ -> None

let line_state_of_string = function
  | "sent" -> Some Sent
  | "confirmed" -> Some Confirmed
  | "unconfirmed" -> Some Unconfirmed
  | _ -> None

let line_state_to_string = function
  | Sent -> "sent"
  | Confirmed -> "confirmed"
  | Unconfirmed -> "unconfirmed"

let entry_of_yojson j =
  match Json_obj.of_yojson j with
  | Error _ -> None
  | Ok o -> (
      match
        ( Json_obj.find o "name",
          Option.bind (Json_obj.find o "created") number,
          Json_obj.find o "id",
          Option.bind (Json_obj.find o "at") number,
          Json_obj.find o "state" )
      with
      | ( Some (`String name),
          Some created,
          Some (`String id),
          Some at,
          Some (`String st) ) -> (
          match line_state_of_string st with
          | Some state -> Some ({ name; created }, { id; at; state })
          | None -> None)
      | _ -> None)

(* dict assignment: a repeated key keeps its first position, takes the new value *)
let assign lines (k, v) =
  if List.exists (fun (k', _) -> k' = k) lines then
    List.map (fun (k', v') -> if k' = k then (k', v) else (k', v')) lines
  else lines @ [ (k, v) ]

let rec take n = function
  | [] -> []
  | x :: r -> if n <= 0 then [] else x :: take (n - 1) r

let max_or_zero doubt now = Float.max (Option.value doubt ~default:0.) now

let adopt ~now stored =
  match Json_obj.of_yojson stored with
  | Error _ -> (empty, true)
  | Ok o -> (
      let items =
        match Json_obj.find o "lines" with
        | None -> Some []
        | Some (`List l) -> Some l
        | Some _ -> None
      in
      match items with
      | None -> (empty, true)
      | Some items ->
          let damaged = List.length items > max_tracked in
          let lines, damaged =
            List.fold_left
              (fun (lines, damaged) item ->
                match entry_of_yojson item with
                | None -> (lines, true)
                | Some kv -> (assign lines kv, damaged))
              ([], damaged) (take max_tracked items)
          in
          let doubt, damaged =
            match Json_obj.find o "doubt_before" with
            | None -> (None, damaged)
            | Some v -> (
                match number v with
                | Some d -> (Some (Float.min d now), damaged)
                | None -> (None, true))
          in
          ({ empty with lines; doubt_before = doubt }, damaged))

let load ~now ~directory stored =
  let now = Instant.to_seconds now in
  match directory with
  | Not_private -> (empty, No_save)
  | Private ->
      let t, damaged =
        match stored with
        | Missing | Unreadable -> (empty, true)
        | Object j -> adopt ~now j
      in
      if damaged then
        ({ t with doubt_before = Some (max_or_zero t.doubt_before now) }, Save)
      else (t, No_save)

let watch t ~now ~directory =
  match directory with
  | Private -> { t with directory_lost = false }
  | Not_private ->
      if t.lines <> [] && not t.directory_lost then
        {
          t with
          directory_lost = true;
          doubt_before =
            Some (max_or_zero t.doubt_before (Instant.to_seconds now));
        }
      else t

let doubted t ~now ~directory (key : incarnation) =
  let t = watch t ~now ~directory in
  (t, match t.doubt_before with Some d -> key.created <= d | None -> false)

let to_yojson t =
  let line ((k : incarnation), (e : entry)) =
    `Assoc
      [
        ("name", `String k.name);
        ("created", `Float k.created);
        ("id", `String e.id);
        ("at", `Float e.at);
        ("state", `String (line_state_to_string e.state));
      ]
  in
  `Assoc
    ([ ("version", `Int 1); ("lines", `List (List.map line t.lines)) ]
    @
    match t.doubt_before with
    | Some d -> [ ("doubt_before", `Float d) ]
    | None -> [])

let empty_state_yojson = `Assoc [ ("version", `Int 1); ("lines", `List []) ]
