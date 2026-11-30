(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids

let max_bytes = 64 * 1024
let max_nodes = 100
let max_depth = 6
let max_text = 2000
let max_states = 16
let max_choices = 32
let max_id = 32

type status = Info | Success | Warning | Danger

type node =
  | Heading of string
  | Text of string
  | Badge of string
  | Shape of string
  | Divider
  | Gear of int
  | Disclosure of { summary : string; children : node list }
  | Checklist of string list
  | Progress of { label : string; value : int }
  | Metric of { label : string; value : string }
  | Status of { label : string; state : status }
  | Card of node list
  | Row of node list
  | Column of node list

type theme = Dark | Light
type choice = { label : string; target : string }
type state = { id : string; nodes : node list; choices : choice list }
type interactive_format = V1 | V2

type body =
  | Static of { title : string; theme : theme; nodes : node list }
  | Interactive of { format : interactive_format; title : string; theme : theme; initial : string; states : state list }

type t = { version : Revision.t; body : body }
type format = Mesh_scene_v0 | Mesh_scene_v1 | Mesh_scene_v2

let body_format = function
  | Static _ -> Mesh_scene_v0
  | Interactive { format = V1; _ } -> Mesh_scene_v1
  | Interactive { format = V2; _ } -> Mesh_scene_v2

let format t = body_format t.body

let format_name = function
  | Mesh_scene_v0 -> "mesh-scene-v0"
  | Mesh_scene_v1 -> "mesh-scene-v1"
  | Mesh_scene_v2 -> "mesh-scene-v2"

let empty = { version = Revision.zero; body = Static { title = "Demo"; theme = Dark; nodes = [] } }
let make next body = { version = Revision.of_next next; body }

module Proposal = struct
  type seen = Seen of Revision.Expected.t | Beyond of string
  type t = { seen : seen; body : body; json : Yojson.Safe.t }

  let to_json t = t.json
end

type error = Invalid | Too_large

let error_message = function Invalid -> "Invalid demo scene" | Too_large -> "Demo scene too large"

(* ---- text predicates ---- *)

let fold_scalars f init s =
  let n = String.length s in
  let rec go i acc =
    if i >= n then acc
    else
      let d = String.get_utf_8_uchar s i in
      go (i + Uchar.utf_decode_length d) (f acc (Uchar.to_int (Uchar.utf_decode_uchar d)))
  in
  go 0 init

(* Python's str.isspace *)
let py_space c =
  (c >= 9 && c <= 13) || (c >= 0x1c && c <= 0x20) || c = 0x85 || c = 0xa0 || c = 0x1680
  || (c >= 0x2000 && c <= 0x200a) || c = 0x2028 || c = 0x2029 || c = 0x202f || c = 0x205f || c = 0x3000

module Text = struct
  let plain ~limit s =
    String.is_valid_utf_8 s
    && fold_scalars (fun (count, ok) c -> (count + 1, ok && not (c < 32 && c <> 10 && c <> 9))) (0, true) s
       |> fun (count, ok) -> ok && count <= limit

  let runtime ~limit s =
    String.length s <= limit && String.is_valid_utf_8 s
    && fold_scalars
         (fun ok c ->
           ok
           &&
           match Uucp.Gc.general_category (Uchar.of_int c) with
           | `Cc | `Cf | `Zl | `Zp -> false
           | _ -> true)
         true s

  let nonblank s = fold_scalars (fun any c -> any || not (py_space c)) false s
end

(* ---- decoding ---- *)

exception Bad

let bad () = raise Bad
let ok_if b = if not b then bad ()

(* The object's fields if its keys are exactly [keys]. *)
let exact keys = function
  | `Assoc l when List.length l = List.length keys && List.for_all (fun k -> List.mem_assoc k l) keys ->
      fun k -> List.assoc k l
  | _ -> bad ()

let str = function `String s -> s | _ -> bad ()
let list = function `List l -> l | _ -> bad ()
let int_in lo hi = function `Int i when i >= lo && i <= hi -> i | _ -> bad ()

(* [_text] with the optional "not blank" test *)
let plain ?(nonblank = false) limit j =
  let s = str j in
  ok_if (Text.plain ~limit s && ((not nonblank) || Text.nonblank s));
  s

let runtime ?(nonblank = false) limit j =
  let s = str j in
  ok_if (Text.runtime ~limit s && ((not nonblank) || Text.nonblank s));
  s

let short_id j =
  let s = str j in
  let n = String.length s in
  let alpha = function 'a' .. 'z' | 'A' .. 'Z' -> true | _ -> false in
  let rest c = alpha c || (c >= '0' && c <= '9') || c = '_' || c = '-' in
  ok_if (n >= 1 && n <= max_id && alpha s.[0] && String.for_all rest s);
  s

let status = function
  | `String "info" -> Info
  | `String "success" -> Success
  | `String "warning" -> Warning
  | `String "danger" -> Danger
  | _ -> bad ()

let theme = function `String "dark" -> Dark | `String "light" -> Light | _ -> bad ()

(* [interactive]: [Some version] for the node of a v1/v2 view, [None] for v0. *)
let rec node count ~interactive depth raw =
  incr count;
  if !count > max_nodes || depth > max_depth then bad ();
  let runtime_v2 = interactive = Some V2 in
  let text_of j = if runtime_v2 then runtime max_text j else plain max_text j in
  let kind = match raw with `Assoc l -> (match List.assoc_opt "type" l with Some k -> k | None -> `Null) | _ -> bad () in
  let static = interactive = None in
  let children get =
    let l = list (get "children") in
    ok_if (List.length l <= 30);
    List.map (node count ~interactive (depth + 1)) l
  in
  match kind with
  | `String (("heading" | "text" | "badge" | "shape") as k) -> (
      let get = exact [ "type"; "text" ] raw in
      let s = text_of (get "text") in
      match k with "heading" -> Heading s | "text" -> Text s | "badge" -> Badge s | _ -> Shape s)
  | `String "divider" ->
      let _get = exact [ "type" ] raw in
      Divider
  | `String "gear" when runtime_v2 ->
      let get = exact [ "type"; "angle" ] raw in
      Gear (int_in 0 359 (get "angle"))
  | `String "disclosure" when static ->
      let get = exact [ "type"; "summary"; "children" ] raw in
      let summary = plain ~nonblank:true 120 (get "summary") in
      Disclosure { summary; children = children get }
  | `String "checklist" when static ->
      let get = exact [ "type"; "items" ] raw in
      let items = list (get "items") in
      ok_if (List.length items >= 1 && List.length items <= 20);
      Checklist (List.map (plain ~nonblank:true 120) items)
  | `String "progress" when static ->
      let get = exact [ "type"; "label"; "value" ] raw in
      let label = plain ~nonblank:true 120 (get "label") in
      Progress { label; value = int_in 0 100 (get "value") }
  | `String "metric" when static ->
      let get = exact [ "type"; "label"; "value" ] raw in
      let label = plain ~nonblank:true 120 (get "label") in
      Metric { label; value = plain ~nonblank:true 120 (get "value") }
  | `String "status" when static ->
      let get = exact [ "type"; "label"; "state" ] raw in
      let label = plain ~nonblank:true 120 (get "label") in
      Status { label; state = status (get "state") }
  | `String (("card" | "row" | "column") as k) -> (
      let get = exact [ "type"; "children" ] raw in
      let c = children get in
      match k with "card" -> Card c | "row" -> Row c | _ -> Column c)
  | _ -> bad ()

(* The version, apart from the rest. *)
type version = Version of int | Huge of string

let valid_natural s =
  let n = String.length s in
  n > 0 && String.for_all (fun c -> c >= '0' && c <= '9') s && (n = 1 || s.[0] <> '0')

let version = function
  | `Int i when i >= 0 -> Version i
  | `Intlit s when valid_natural s -> (
      (* Yojson uses [Intlit] only for an integer too large for [int], but [of_json] takes any tree. *)
      match int_of_string_opt s with Some i -> Version i | None -> Huge s)
  | _ -> bad ()

let body_of_json raw =
  let count = ref 0 in
  let fmt = match raw with `Assoc l -> List.assoc_opt "format" l | _ -> bad () in
  match fmt with
  | Some (`String (("mesh-scene-v1" | "mesh-scene-v2") as name)) ->
      let v = if name = "mesh-scene-v1" then V1 else V2 in
      let get = exact [ "format"; "version"; "title"; "theme"; "initial"; "states" ] raw in
      let ver = version (get "version") in
      let title = (if v = V2 then runtime else plain) 120 (get "title") in
      let theme = theme (get "theme") in
      let initial = short_id (get "initial") in
      let states = list (get "states") in
      ok_if (List.length states >= 1 && List.length states <= max_states);
      let choices = ref 0 in
      let label_text j = (if v = V2 then runtime else plain) ~nonblank:true 120 j in
      let states =
        List.map
          (fun st ->
            let sget = exact [ "id"; "view"; "choices" ] st in
            let id = short_id (sget "id") in
            let vget = exact [ "format"; "nodes" ] (sget "view") in
            ok_if (vget "format" = `String ("mesh-view-v" ^ if v = V1 then "1" else "2"));
            let nodes = list (vget "nodes") in
            ok_if (List.length nodes <= 30);
            let cs = list (sget "choices") in
            let nodes = List.map (node count ~interactive:(Some v) 0) nodes in
            choices := !choices + List.length cs;
            let cs =
              List.map
                (fun c ->
                  let cget = exact [ "label"; "target" ] c in
                  let label = label_text (cget "label") in
                  { label; target = short_id (cget "target") })
                cs
            in
            { id; nodes; choices = cs })
          states
      in
      let ids = List.map (fun s -> s.id) states in
      ok_if (List.length (List.sort_uniq String.compare ids) = List.length ids);
      ok_if (List.mem initial ids && !choices <= max_choices);
      ok_if (List.for_all (fun s -> List.for_all (fun c -> List.mem c.target ids) s.choices) states);
      (ver, Interactive { format = v; title; theme; initial; states })
  | _ ->
      let get = exact [ "format"; "version"; "title"; "theme"; "nodes" ] raw in
      ok_if (get "format" = `String "mesh-scene-v0");
      let ver = version (get "version") in
      let title = plain 120 (get "title") in
      let theme = theme (get "theme") in
      let nodes = list (get "nodes") in
      ok_if (List.length nodes <= 30);
      (ver, Static { title; theme; nodes = List.map (node count ~interactive:None 0) nodes })

(* ---- encoding ---- *)

let rec node_to_json : node -> Yojson.Safe.t = function
  | Heading s -> `Assoc [ ("type", `String "heading"); ("text", `String s) ]
  | Text s -> `Assoc [ ("type", `String "text"); ("text", `String s) ]
  | Badge s -> `Assoc [ ("type", `String "badge"); ("text", `String s) ]
  | Shape s -> `Assoc [ ("type", `String "shape"); ("text", `String s) ]
  | Divider -> `Assoc [ ("type", `String "divider") ]
  | Gear a -> `Assoc [ ("type", `String "gear"); ("angle", `Int a) ]
  | Disclosure { summary; children } ->
      `Assoc [ ("type", `String "disclosure"); ("summary", `String summary); ("children", `List (List.map node_to_json children)) ]
  | Checklist items -> `Assoc [ ("type", `String "checklist"); ("items", `List (List.map (fun s -> `String s) items)) ]
  | Progress { label; value } -> `Assoc [ ("type", `String "progress"); ("label", `String label); ("value", `Int value) ]
  | Metric { label; value } -> `Assoc [ ("type", `String "metric"); ("label", `String label); ("value", `String value) ]
  | Status { label; state } ->
      let s = match state with Info -> "info" | Success -> "success" | Warning -> "warning" | Danger -> "danger" in
      `Assoc [ ("type", `String "status"); ("label", `String label); ("state", `String s) ]
  | Card c -> `Assoc [ ("type", `String "card"); ("children", `List (List.map node_to_json c)) ]
  | Row c -> `Assoc [ ("type", `String "row"); ("children", `List (List.map node_to_json c)) ]
  | Column c -> `Assoc [ ("type", `String "column"); ("children", `List (List.map node_to_json c)) ]

let theme_json = function Dark -> `String "dark" | Light -> `String "light"

let json_with ~version body : Yojson.Safe.t =
  let nodes l = `List (List.map node_to_json l) in
  match body with
  | Static { title; theme; nodes = n } ->
      `Assoc
        [ ("format", `String "mesh-scene-v0"); ("version", version); ("title", `String title);
          ("theme", theme_json theme); ("nodes", nodes n) ]
  | Interactive { format; title; theme; initial; states } ->
      let name = match format with V1 -> "mesh-scene-v1" | V2 -> "mesh-scene-v2" in
      let view = match format with V1 -> "mesh-view-v1" | V2 -> "mesh-view-v2" in
      let state s =
        `Assoc
          [ ("id", `String s.id);
            ("view", `Assoc [ ("format", `String view); ("nodes", nodes s.nodes) ]);
            ("choices",
              `List (List.map (fun c -> `Assoc [ ("label", `String c.label); ("target", `String c.target) ]) s.choices)) ]
      in
      `Assoc
        [ ("format", `String name); ("version", version); ("title", `String title); ("theme", theme_json theme);
          ("initial", `String initial); ("states", `List (List.map state states)) ]

let to_json t = json_with ~version:(`Int (Revision.to_int t.version)) t.body
let to_string t = Demo_json.to_string ~ascii:false (to_json t)

(* ---- the boundaries ---- *)

let size_ok json = String.length (Demo_json.to_string ~ascii:false json) <= max_bytes

let within_limit t = size_ok (to_json t)

let of_json_checked raw : (Proposal.t, error) result =
  match body_of_json raw with
  | exception Bad -> Error Invalid
  | ver, body ->
      let version_json, seen =
        match ver with
        | Version i -> (`Int i, Proposal.Seen (Revision.Expected.of_revision (Option.get (Revision.of_int i))))
        | Huge s -> (`Intlit s, Proposal.Beyond s)
      in
      let json = json_with ~version:version_json body in
      if size_ok json then Ok { Proposal.seen; body; json } else Error Too_large

let of_stored raw =
  match body_of_json raw with
  | exception Bad -> Error ()
  | Version i, body when size_ok (json_with ~version:(`Int i) body) -> (
      match Revision.of_int i with Some version -> Ok { version; body } | None -> Error ())
  | _ -> Error ()

let of_json = of_json_checked

module Submitted = struct
  type t = Json of Yojson.Safe.t | Lone_surrogate
  type refused = Body_too_large | Not_json

  let body_limit = max_bytes
  let limits = { Mesh_jsonl_value.max_bytes = body_limit; max_depth = 128; invalid_utf8 = Reject }

  let of_body text =
    if String.length text > body_limit then Error Body_too_large
    else
      let text = Demo_json.strip_bom text in
      match Mesh_jsonl_value.decode limits text with
      | Error _ -> Error Not_json
      | Ok json -> Ok (if Mesh_jsonl_value.replace_lone_surrogates text <> text then Lone_surrogate else Json json)

  let of_json j = Json j
  let validate = function Json j -> of_json_checked j | Lone_surrogate -> Error Invalid
end
