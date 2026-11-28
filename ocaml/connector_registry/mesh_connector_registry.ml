(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type action_effect = Read | Mutate

type action = { id : string; action_effect : action_effect }

type error =
  | Invalid_manifest
  | Unknown_bundle
  | Bundle_exists
  | Not_active
  | Already_active
  | Runtime_mismatch
  | Unknown_action
  | Invalid_grant
  | Grant_exists
  | Grant_missing
  | Denied

type runtime = { id : string; version : string; digest : string; actions : string list }

type binding = {
  subject : string;
  project : string;
  resource : string;
}

type state = Registered | Active

type entry = {
  id : string;
  version : string;
  digest : string;
  actions : action list;
  state : state;
}

type manifest = entry

let bounded max valid value =
  let size = String.length value in
  size > 0 && size <= max && String.for_all valid value

let alnum = function 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' -> true | _ -> false

let namespace value =
  let parts = String.split_on_char '.' value in
  List.length parts >= 3
  && bounded 100 (fun _ -> true) value
  && List.for_all
       (bounded 40 (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false))
       parts
  && not (List.mem (List.hd parts) [ "mesh"; "core" ])

let version_label =
  bounded 64 (fun c -> alnum c || c = '.' || c = '-' || c = '+')

let valid_digest value =
  String.length value = 64
  && String.for_all (function 'a' .. 'f' | '0' .. '9' -> true | _ -> false) value

let closed keys fields =
  List.sort String.compare (List.map fst fields) = List.sort String.compare keys

let decode_action prefix = function
  | `Assoc fields when closed [ "id"; "effect" ] fields -> (
      match (List.assoc "id" fields, List.assoc "effect" fields) with
      | `String id, `String effect_name when String.starts_with ~prefix id ->
          let suffix = String.sub id (String.length prefix) (String.length id - String.length prefix) in
          if not (bounded 64 (fun c -> alnum c || c = '_' || c = '-') suffix) then None
          else (
            match effect_name with
            | "read" -> Some { id; action_effect = Read }
            | "mutation" -> Some { id; action_effect = Mutate }
            | _ -> None)
      | _ -> None)
  | _ -> None

let decode_manifest digest fields =
  match
    (List.assoc "manifestVersion" fields, List.assoc "id" fields,
     List.assoc "version" fields, List.assoc "actions" fields)
  with
  | `Int 1, `String id, `String version, `List actions
    when namespace id && version_label version && actions <> [] && List.length actions <= 64 ->
      let decoded = List.filter_map (decode_action (id ^ ".")) actions in
      let action_ids = List.map (fun (action : action) -> action.id) decoded in
      if List.length actions <> List.length (List.sort_uniq String.compare action_ids) then
        Error Invalid_manifest
      else Ok { id; version; digest; actions = decoded; state = Registered }
  | _ -> Error Invalid_manifest

let manifest ~digest = function
  | `Assoc fields
    when valid_digest digest && closed [ "manifestVersion"; "id"; "version"; "actions" ] fields ->
      decode_manifest digest fields
  | _ -> Error Invalid_manifest

module Digests = Map.Make (String)

module Grants = Set.Make (struct
  type t = string * binding
  let compare = compare
end)

type installed = { entry : entry; grants : Grants.t }
type t = installed Digests.t

let empty = Digests.empty
let entries registry = List.map (fun (_, installed) -> installed.entry) (Digests.bindings registry)

let register registry (manifest : manifest) =
  if Digests.mem manifest.digest registry then Error Bundle_exists
  else Ok (Digests.add manifest.digest { entry = manifest; grants = Grants.empty } registry)

let lookup registry digest =
  match Digests.find_opt digest registry with
  | None -> Error Unknown_bundle
  | Some installed -> Ok installed

let replace registry digest installed = Ok (Digests.add digest installed registry)

let ( let* ) = Result.bind

let activate registry (runtime : runtime) =
  let* installed = lookup registry runtime.digest in
  let entry = installed.entry in
  if Digests.exists (fun _ installed -> installed.entry.id = entry.id && installed.entry.state = Active) registry then
    Error Already_active
  else if runtime.id <> entry.id || runtime.version <> entry.version
          || List.sort String.compare runtime.actions
             <> List.sort String.compare (List.map (fun (action : action) -> action.id) entry.actions)
  then Error Runtime_mismatch
  else replace registry runtime.digest { installed with entry = { entry with state = Active } }

let active_bundle registry digest =
  let* installed = lookup registry digest in
  if installed.entry.state = Active then Ok installed else Error Not_active

let deactivate registry ~digest =
  let* installed = active_bundle registry digest in
  replace registry digest { entry = { installed.entry with state = Registered }; grants = Grants.empty }

let find_action installed id =
  match List.find_opt (fun (action : action) -> action.id = id) installed.entry.actions with
  | None -> Error Unknown_action
  | Some action -> Ok action

let valid_binding binding =
  let valid = bounded 256 (fun c -> alnum c || c = '.' || c = '_' || c = '-' || c = ':') in
  valid binding.subject && valid binding.project && valid binding.resource

let grant registry ~digest ~action binding =
  let* installed = active_bundle registry digest in
  let* _ = find_action installed action in
  let key = (action, binding) in
  if not (valid_binding binding) then Error Invalid_grant
  else if Grants.mem key installed.grants then Error Grant_exists
  else replace registry digest { installed with grants = Grants.add key installed.grants }

let revoke registry ~digest ~action binding =
  let* installed = active_bundle registry digest in
  let key = (action, binding) in
  if not (Grants.mem key installed.grants) then Error Grant_missing
  else replace registry digest { installed with grants = Grants.remove key installed.grants }

let authorize registry ~digest ~action binding =
  let* installed = active_bundle registry digest in
  let* declared = find_action installed action in
  if Grants.mem (action, binding) installed.grants then Ok declared else Error Denied
