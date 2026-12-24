(******************************************************************************)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                  *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                           *)
(******************************************************************************)

(* Portions adapted from the MIT-licensed Tezos profiler PPX,
   copyright 2024 Nomadic Labs. See scripts/bundle/notices/tezos-profiler.MIT. *)

(* Adapted from Tezos src/lib_ppx_profiler/ppx_profiler.ml and expression.ml:
   remove the handled attribute and wrap its expression in a profiler thunk.
   Mesh uses synchronous Eio spans with runtime activation. Dune's opt-in
   instrumentation backend makes the annotations inert in ordinary builds. *)
open Ppxlib

let names = [ "mesh.profile"; "mesh.profile.trace"; "mesh.profile.install" ]

let constructor expression name =
  match expression.pexp_desc with
  | Pexp_construct ({ txt = Lident value; _ }, None) -> value = name
  | _ -> false

let valid_label label =
  String.length label > 0 && String.length label <= 128
  && String.for_all (function
      | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '.' | '_' | '-' -> true
      | _ -> false) label

let mapper =
  object
    inherit Ast_traverse.map as super

    method! expression expression =
      let handled, remaining =
        List.partition (fun attribute -> List.mem attribute.attr_name.txt names)
          expression.pexp_attributes
      in
      let expression = super#expression { expression with pexp_attributes = remaining } in
      let loc = expression.pexp_loc in
      match handled with
      | [] -> expression
      | [ { attr_name = { txt = "mesh.profile.trace"; _ }; attr_payload = PStr []; _ } ]
        when constructor expression "None" ->
          [%expr Mesh_profile.trace ()]
      | [ { attr_name = { txt = "mesh.profile.install"; _ }; attr_payload = PStr []; _ } ]
        when constructor expression "()" ->
          [%expr Mesh_profile.install_signals ()]
      | [ { attr_name = { txt = "mesh.profile"; _ };
            attr_payload = PStr [ { pstr_desc = Pstr_eval
              ({ pexp_desc = Pexp_tuple [ trace;
                  { pexp_desc = Pexp_constant (Pconst_string (label, _, _)); _ } ]; _ }, _); _ } ]; _ } ]
        when valid_label label ->
          let label = Ast_builder.Default.estring ~loc label in
          [%expr Mesh_profile.span [%e trace] [%e label] (fun () -> [%e expression])]
      | _ ->
          Location.raise_errorf ~loc
            "mesh.profile expects (trace, literal label); trace annotates None and install annotates ()"
  end

let () = Driver.register_transformation "mesh_profile" ~impl:mapper#structure
