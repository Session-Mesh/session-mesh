(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Parsetree
open Longident

(* Inspect syntax only. The compiler delimits expressions, including local opens,
   and excludes comments, literals and binding names from identifier uses. *)
let reads_environment tree =
  let builtin_modules = [ "Sys"; "Unix"; "UnixLabels" ] in
  let modules = ref builtin_modules and opened = ref false in
  let scoped visit =
    let saved = !modules, !opened in
    visit ();
    modules := fst saved;
    opened := snd saved
  in
  let known = function
    | Lident name -> List.mem name !modules
    | Ldot (Lident "Stdlib", name) -> List.mem name builtin_modules
    | _ -> false
  in
  let rec direct m =
    match m.pmod_desc with
    | Pmod_ident path -> known path.txt
    | Pmod_constraint (inner, _) -> direct inner
    | _ -> false
  in
  let bind name m =
    Option.iter (fun id ->
        let rest = List.filter ((<>) id) !modules in
        modules := if direct m then id :: rest else rest) name
  in
  let reader = function
    | "getenv" | "getenv_opt" | "secure_getenv" | "unsafe_environment"
    | "environment" -> true
    | _ -> false
  in
  let exception Found in
  let base = Ast_iterator.default_iterator in
  let iterator =
    { base with
      structure = (fun self items -> scoped (fun () -> base.structure self items));
      structure_item = (fun self item ->
        base.structure_item self item;
        match item.pstr_desc with
        | Pstr_open { popen_expr = o; _ } | Pstr_include { pincl_mod = o; _ } ->
            opened := !opened || direct o
        | Pstr_module b -> bind b.pmb_name.txt b.pmb_expr
        | _ -> ());
      expr = (fun self expr ->
        match expr.pexp_desc with
        | Pexp_ident { txt = Lident name; _ } when !opened && reader name -> raise Found
        | Pexp_ident { txt = Ldot (owner, name); _ } when known owner && reader name -> raise Found
        | Pexp_open (o, body) ->
            self.module_expr self o.popen_expr;
            scoped (fun () -> opened := !opened || direct o.popen_expr; self.expr self body)
        | Pexp_letmodule (name, m, body) ->
            self.module_expr self m;
            scoped (fun () -> bind name.txt m; self.expr self body)
        | _ -> base.expr self expr) }
  in
  try iterator.structure iterator tree; false with Found -> true

let check path input =
  Location.init input path;
  try if reads_environment (Parse.implementation input) then print_endline path
  with exn -> Location.report_exception Format.err_formatter exn; exit 2

let () =
  if Array.length Sys.argv = 1 then check "<stdin>" (Lexing.from_channel stdin)
  else
    Array.iteri (fun i path ->
        if i > 0 then In_channel.with_open_bin path (fun ch ->
            check path (Lexing.from_channel ch))) Sys.argv
