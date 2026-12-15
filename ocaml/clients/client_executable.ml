(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type unsupported = Unsupported_executable_inspection
type resolution = { executable : string option; major_decimal : string option }
type operations = {
  resolved : environ:(string * string) list -> (resolution, unsupported) result;
  version : executable:string -> environ:(string * string) list -> (string option, unsupported) result;
}
module type S = sig
  val create : Client_preparation.runtime -> operations
end

module Unsupported : S = struct
  let create _ = {
    resolved = (fun ~environ:_ -> Error Unsupported_executable_inspection);
    version = (fun ~executable:_ ~environ:_ -> Error Unsupported_executable_inspection);
  }
end

module Opencode : S = struct
  let create (runtime : Client_preparation.runtime) =
    let cache = Lh_opencode.cache () in
    let version ~executable ~environ =
      Ok (Lh_opencode.version runtime.helpers cache executable (Lh_types.Env.of_list environ)) in
    let resolved ~environ =
      let env = Lh_types.Env.of_list environ in
      let executable, kind = Lh_opencode.resolved runtime.helpers cache env in
      let major_decimal = match executable, kind with
        | None, _ -> None
        | Some _, Lh_opencode.V1 -> Some "1"
        | Some _, Lh_opencode.V2 -> Some "2"
        | Some _, (Lh_opencode.Not_found | Lh_opencode.Unreadable) -> None
        | Some path, Lh_opencode.Unsupported ->
            Option.map (fun version ->
              match String.index_opt version '.' with
              | None -> version | Some index -> String.sub version 0 index)
              (Lh_opencode.version runtime.helpers cache path env)
      in
      Ok { executable; major_decimal }
    in
    { resolved; version }
end
