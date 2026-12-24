(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Parsetree
open Longident

(* Inspect syntax only. The compiler delimits expressions, including local opens,
   and excludes comments, literals and binding names from identifier uses. *)
let reads_environment tree =
  let readers = function
    | "Sys" -> ["getenv"; "getenv_opt"]
    | "Unix" | "UnixLabels" -> ["getenv"; "secure_getenv"; "unsafe_getenv"; "unsafe_environment"; "environment"]
    | _ -> []
  in
  let modules = ref [] and visible = ref [] in
  let scoped visit =
    let saved = !modules, !visible in
    visit ();
    modules := fst saved;
    visible := snd saved
  in
  let resolve name = Option.value (List.assoc_opt name !modules) ~default:name in
  let owner = function
    | Lident name -> resolve name
    | Ldot (Lident root, name) when resolve root = "Stdlib" -> name
    | _ -> ""
  in
  let rec direct m =
    match m.pmod_desc with
    | Pmod_ident path -> owner path.txt
    | Pmod_constraint (inner, _) -> direct inner
    | _ -> ""
  in
  let bind name m =
    Option.iter (fun id -> modules := (id, direct m) :: !modules) name
  in
  let expose m =
    match direct m with
    | "Stdlib" -> modules := ("Sys", "Sys") :: !modules
    | name -> visible := readers name @ !visible
  in
  let base = Ast_iterator.default_iterator in
  let shadow pattern =
    let collect = { base with pat = (fun self p ->
        (match p.ppat_desc with
         | Ppat_var name | Ppat_alias (_, name) ->
             visible := List.filter ((<>) name.txt) !visible
         | _ -> ());
        base.pat self p) } in
    collect.pat collect pattern
  in
  let bindings self flag values =
    let hide () = List.iter (fun b -> shadow b.pvb_pat) values in
    if flag = Asttypes.Recursive then hide ();
    List.iter (self.Ast_iterator.value_binding self) values;
    if flag = Asttypes.Nonrecursive then hide ()
  in
  let exception Found in
  let iterator =
    { base with
      structure = (fun self items -> scoped (fun () -> base.structure self items));
      structure_item = (fun self item ->
        match item.pstr_desc with
        | Pstr_value (flag, values) -> bindings self flag values
        | _ ->
            base.structure_item self item;
            (match item.pstr_desc with
             | Pstr_open { popen_expr = o; _ } | Pstr_include { pincl_mod = o; _ } -> expose o
             | Pstr_module b -> bind b.pmb_name.txt b.pmb_expr
             | _ -> ()));
      case = (fun self c ->
        scoped (fun () -> shadow c.pc_lhs; base.case self c));
      expr = (fun self expr ->
        let visit = self.expr self in
        match expr.pexp_desc with
        | Pexp_ident { txt = Lident name; _ } when List.mem name !visible -> raise Found
        | Pexp_ident { txt = Ldot (m, name); _ } when List.mem name (readers (owner m)) -> raise Found
        | Pexp_open (o, body) ->
            self.module_expr self o.popen_expr;
            scoped (fun () -> expose o.popen_expr; visit body)
        | Pexp_letmodule (name, m, body) ->
            self.module_expr self m;
            scoped (fun () -> bind name.txt m; visit body)
        | Pexp_let (flag, values, body) ->
            scoped (fun () -> bindings self flag values; visit body)
        | Pexp_letop op ->
            let ops = op.let_ :: op.ands in
            List.iter (fun b -> visit b.pbop_exp) ops;
            scoped (fun () -> List.iter (fun b -> shadow b.pbop_pat) ops; visit op.body)
        | Pexp_function (params, _, body) ->
            scoped (fun () ->
              List.iter (fun p -> match p.pparam_desc with
                | Pparam_val (_, default, pat) -> Option.iter visit default; shadow pat
                | Pparam_newtype _ -> ()) params;
              match body with
              | Pfunction_body e -> visit e
              | Pfunction_cases (cases, _, _) -> self.cases self cases)
        | Pexp_for (pat, first, last, _, body) ->
            visit first; visit last;
            scoped (fun () -> shadow pat; visit body)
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
