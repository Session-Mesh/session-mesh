(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Scripted scenarios of the readers: the native host and the producer are
   scripted by the vector, as the Python driver of
   tests/project-reads-differential.test.ts scripts them. *)

open Mesh_project_reads
open Vec

type t = { root : string; mutable digests : (string * string) list }

let make root = { root; digests = [] }

let rec subst s (v : json) : json =
  match v with
  | `String x -> `String (replace_all ~sub:"$ROOT" ~by:s.root x)
  | `List l -> `List (List.map (subst s) l)
  | `Assoc [ ("$source", `List [ root; task ]) ] ->
      let root = string_of (subst s root) in
      let task = match task with `String t -> Some t | _ -> None in
      let id = Project_artifacts.source_id_of_text root task in
      if not (List.mem_assoc id s.digests) then
        s.digests <- s.digests @ [ (id, Printf.sprintf "$source[%d]" (List.length s.digests)) ];
      `Assoc [ ("id", `String id); ("scope", `String "task"); ("task", task |> function Some t -> `String t | None -> `Null) ]
  | `Assoc [ ("$float", `String f) ] -> `Float (float_of_string f)
  | `Assoc [ ("$pad", `List [ `Int n; `String unit ]) ] ->
      let b = Buffer.create n in
      for _ = 1 to n do Buffer.add_string b unit done;
      `String (Buffer.contents b)
  | `Assoc l -> `Assoc (List.map (fun (k, x) -> (replace_all ~sub:"$ROOT" ~by:s.root k, subst s x)) l)
  | other -> other

let rec normal s (v : json) : json =
  match v with
  | `String x -> ( match List.assoc_opt x s.digests with Some l -> `String l | None -> `String (replace_all ~sub:s.root ~by:"$ROOT" x))
  | `List l -> `List (List.map (normal s) l)
  | `Assoc l -> `Assoc (List.map (fun (k, x) -> (replace_all ~sub:s.root ~by:"$ROOT" k, normal s x)) l)
  | other -> other

let assoc_update base patch =
  match (base, patch) with
  | `Assoc b, `Assoc p ->
      `Assoc (List.filter (fun (k, _) -> not (List.mem_assoc k p)) b @ p)
  | _ -> base

let drop keys = function `Assoc l -> `Assoc (List.filter (fun (k, _) -> not (List.mem k keys)) l) | v -> v

let has key v = match v with `Assoc l -> List.mem_assoc key l | _ -> false

(* The reply of the native host to one settings request. *)
let host_reply case s ~request ~target ~step ~defaults =
  let kind = string_of (member "kind" target) in
  let by_kind = member "by_kind" case in
  let settings = if has kind by_kind then member kind by_kind else List.assoc kind defaults in
  let settings = if has ("by_kind_" ^ kind) step then member ("by_kind_" ^ kind) step else settings in
  let field k = member k request in
  let reply : json =
    `Assoc
      [
        ("kind", `String "mesh-project-reply");
        ("version", `Int 1);
        ("op", `String "project_read");
        ("status", `String "ok");
        ("boot", field "boot");
        ("machine_id", field "machine_id");
        ("revision", field "revision");
        ("project", `Assoc [ ("id", field "project_id") ]);
        ("observation_settings", settings);
      ]
  in
  if has "replace" step then subst s (member "replace" step)
  else
    let reply = assoc_update reply (subst s (match member "patch" step with `Null -> `Assoc [] | p -> p)) in
    let reply = drop (match member "drop" step with `List l -> List.map string_of l | _ -> []) reply in
    subst s reply

let ctx : (string * json) list =
  [
    ("project_id", `String "project_one");
    ("source_id", `String "roster");
    ("boot", `String (String.make 64 'a'));
    ("machine_id", `String "machine_one");
    ("revision", `String ("cfg1_" ^ String.make 64 'b'));
  ]

let request_of s case =
  match subst s (member "query" case) with
  | `Assoc q -> `Assoc (List.filter (fun (k, _) -> not (List.mem_assoc k q)) ctx @ q)
  | _ -> failwith "query"

let getenv_of case key = match member "env" case with `Assoc l -> ( match List.assoc_opt key l with Some (`String v) -> Some v | _ -> None) | _ -> None

let call_json ~root exe argv : json =
  `Assoc
    [
      ("exe", match exe with Some e -> `String (replace_all ~sub:root ~by:"$ROOT" e) | None -> `Null);
      ("argv", `List (List.map (fun a -> `String (replace_all ~sub:root ~by:"$ROOT" a)) argv));
    ]

let all_codes =
  Refusal.
    [
      Unsafe_source; Source_unavailable; Native_unavailable; Native_refused; Context_changed; Source_disabled;
      Unknown_source; Artifact_selector_unavailable; Roster_runtime_unavailable; Producer_output_limit;
      Producer_refused; Producer_invalid; Producer_context_mismatch; Roadmap_task_required;
      Roadmap_task_unavailable; Roadmap_changed; Selector_mismatch; Artifact_capability_unavailable;
      Stale_reference; Reader_capacity; Reader_deadline; Reader_disconnected; Reader_invalid; Result_capacity;
      Issue_provider_unavailable; Issue_source_unavailable; Issue_cli_unavailable; Issue_read_unavailable;
      Source_changed; Issue_reader_busy; Issue_reader_deadline; Issue_reader_disconnected; Issue_reader_invalid;
      Issue_result_capacity;
    ]

(* The producer, scripted: [refuse] gives a refusal, [result] a reply; a call
   past the script is a failure (Python's ValueError, "reader-invalid"). *)
let cli ?(command = false) s ~root ~script ~cli_calls =
  {
    Cli_runner.run =
      (fun ~allow_list:_ ~executable args ->
        (* [projectissues.command] refuses a missing program before the runner *)
        if command && (executable = None || executable = Some "") then Error (Refusal.v Unsupported Roster_runtime_unavailable)
        else begin
        cli_calls := call_json ~root executable args :: !cli_calls;
        match !script with
        | [] -> failwith "script exhausted"
        | item :: rest -> (
            script := rest;
            match member "refuse" item with
            | `List [ `String st; `String code ] ->
                let status =
                  match st with
                  | "refused" -> Refusal.Refused | "unsupported" -> Unsupported | "stale" -> Stale | "failed" -> Failed
                  | "unavailable" -> Unavailable | "cancelled" -> Cancelled | _ -> Busy
                in
                Error (Refusal.v status (List.find (fun c -> Refusal.code_string c = code) all_codes))
            | _ -> Ok (subst s (member "result" item))) end);
  }

let iso_shape s =
  let digit i = i < String.length s && s.[i] >= '0' && s.[i] <= '9' in
  let at i c = i < String.length s && s.[i] = c in
  let digits a n = List.for_all digit (List.init n (fun k -> a + k)) in
  digits 0 4 && at 4 '-' && digits 5 2 && at 7 '-' && digits 8 2 && at 10 'T' && digits 11 2 && at 13 ':' && digits 14 2
  && at 16 ':' && digits 17 2
  &&
  match String.length s with
  | 25 -> String.sub s 19 6 = "+00:00"
  | 32 -> at 19 '.' && digits 20 6 && String.sub s 26 6 = "+00:00"
  | _ -> false

let rec iso_normal (v : json) : json =
  match v with
  | `Assoc l ->
      `Assoc
        (List.map
           (fun (k, x) ->
             match (k, x) with "observed_at", `String t when iso_shape t -> (k, `String "$iso") | _ -> (k, iso_normal x))
           l)
  | other -> other

let defaults selector =
  [
    ( "project",
      `Assoc [ ("kind", `String "project"); ("plan", `Assoc [ ("repository", `Bool false); ("source_ids", `List [ `String "roster" ]) ]) ] );
    ( "source",
      `Assoc
        [
          ("kind", `String "source");
          ( "source",
            `Assoc
              [ ("id", `String "roster"); ("kind", `String "roster"); ("label", `String "Configured"); ("selector", selector) ] );
        ] );
  ]

