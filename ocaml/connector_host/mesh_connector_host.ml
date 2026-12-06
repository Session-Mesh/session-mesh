(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Policy = Mesh_connector_registry
module Process = Connector_process
module Session_info = Connector_session_info

type error = Policy of Policy.error | Read_only | Execution_failed
type executor = Yojson.Safe.t -> (Yojson.Safe.t, unit) result

type installation = { digest : string; process : Process.t }

let execute run input =
  try run input
  with
  | (Eio.Cancel.Cancelled _ | Out_of_memory | Stack_overflow | Sys.Break) as error ->
      raise error
  | _ -> Error ()

module Grants = Map.Make (struct
  type t = string * string * Policy.binding

  let compare = compare
end)

type grant = { identity : unit ref; run : executor }

type t = {
  lock : Mutex.t;
  mutable registry : Policy.t;
  mutable grants : grant Grants.t;
}

let create () =
  { lock = Mutex.create (); registry = Policy.empty; grants = Grants.empty }

let policy result = Result.map_error (fun error -> Policy error) result
let ( let* ) = Result.bind

let with_policy t operation =
  Mutex.protect t.lock (fun () ->
      let* registry, grants = operation t.registry t.grants in
      t.registry <- registry;
      t.grants <- grants;
      Ok ())

let register t manifest =
  with_policy t (fun registry grants ->
      let* registry = policy (Policy.register registry manifest) in
      Ok (registry, grants))

let activate t runtime =
  with_policy t (fun registry grants ->
      let* registry = policy (Policy.activate registry runtime) in
      Ok (registry, grants))

let deactivate t ~digest =
  with_policy t (fun registry grants ->
      let* registry = policy (Policy.deactivate registry ~digest) in
      Ok (registry, Grants.filter (fun (d, _, _) _ -> d <> digest) grants))

let authorize registry ~digest ~action binding =
  let* declared = policy (Policy.authorize registry ~digest ~action binding) in
  match declared.action_effect with Read -> Ok () | Mutate -> Error Read_only

let grant_read t ~digest ~action binding run =
  with_policy t (fun registry grants ->
      let* registry = policy (Policy.grant registry ~digest ~action binding) in
      let* () = authorize registry ~digest ~action binding in
      let grant = { identity = ref (); run } in
      Ok (registry, Grants.add (digest, action, binding) grant grants))

let revoke t ~digest ~action binding =
  with_policy t (fun registry grants ->
      let* registry = policy (Policy.revoke registry ~digest ~action binding) in
      Ok (registry, Grants.remove (digest, action, binding) grants))

let read t ~digest ~action binding input =
  let key = (digest, action, binding) in
  let current () =
    let* () = authorize t.registry ~digest ~action binding in
    match Grants.find_opt key t.grants with
    | Some grant -> Ok grant
    | None -> Error (Policy Denied)
  in
  let* grant = Mutex.protect t.lock current in
  let result = execute grant.run input |> Result.map_error (fun () -> Execution_failed) in
  Mutex.protect t.lock (fun () ->
      let* renewed = current () in
      if renewed.identity == grant.identity then result else Error (Policy Denied))

let install_local t ~path ~sha256 ~digest manifest =
  let metadata = `List [ `String "mesh-connector-local-v1"; `String sha256; manifest ] in
  let expected =
    Yojson.Safe.to_string metadata |> Digestif.SHA256.digest_string |> Digestif.SHA256.to_hex
  in
  if expected <> digest then Error (Policy Invalid_manifest)
  else
    let* manifest = policy (Policy.manifest ~digest manifest) in
    let* process = Process.pin ~path ~sha256 |> Result.map_error (fun () -> Execution_failed) in
    let* () = register t manifest in
    Ok { digest; process }

let installation_digest t = t.digest

let activate_process t ~digest ~exchange =
  let invalid = Error (Policy Runtime_mismatch) in
  match execute exchange (`Assoc [ ("op", `String "describe"); ("protocol", `Int 1) ]) with
  | Error () -> Error Execution_failed
  | Ok (`Assoc fields) -> (
      match List.sort compare fields with
      | [
       ("actions", `List actions);
       ("id", `String id);
       ("protocol", `Int 1);
       ("version", `String version);
      ] ->
          let actions' = List.filter_map (function `String id -> Some id | _ -> None) actions in
          if List.length actions' <> List.length actions then invalid
          else activate t { Policy.id; version; digest; actions = actions' }
      | _ -> invalid)
  | Ok _ -> invalid

let activate_local t ~clock ~manager ~timeout installation =
  let exchange = Process.exchange ~clock ~manager installation.process ~timeout in
  activate_process t ~digest:installation.digest ~exchange
