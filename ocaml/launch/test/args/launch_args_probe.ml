(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The OCaml side of tests/launch-args-parity.test.ts: one JSON case per line
   on stdin, one JSON result per line on stdout, in the shape the Python
   driver of that test prints. The installation is read from this process's
   environment, as agentmcp.py reads it at import. Usage: probe <source dir>. *)

module J = Launch_json

let str = function J.String s -> s | _ -> failwith "string expected"
let strs = function J.List l -> List.map str l | _ -> failwith "list expected"

let field k = function
  | J.Object f -> (
      match List.assoc_opt k f with Some v -> v | None -> J.Null)
  | _ -> J.Null

let words l = J.List (List.map (fun s -> J.String s) l)
let opt = function Some s -> J.String s | None -> J.Null

let resumable k =
  match Launch_agent.Resumable.of_string k with
  | Some k -> k
  | None -> failwith "kind"

let run install fs case =
  match str (field "op" case) with
  | "resume" -> (
      let sid =
        Option.get (Launch_argv.conversation (str (field "sid" case)))
      in
      match
        Launch_resume.resume_argv install fs
          (resumable (str (field "kind" case)))
          (strs (field "argv" case))
          sid
      with
      | Ok argv -> J.Object [ ("ok", words (Launch_resume.Arg.render argv)) ]
      | Error ((Launch_resume.Refused _ | Strict_json _) as e) ->
          J.Object [ ("refused", J.String (Launch_resume.message e)) ]
      | Error (Launch_resume.Home_unknown as e) ->
          J.Object
            [ ("error", J.String ("RuntimeError: " ^ Launch_resume.message e)) ]
      )
  | "claude_args" -> (
      match Launch_resume.claude_args install fs (strs (field "args" case)) with
      | Ok a -> words (Launch_resume.Arg.render a)
      | Error (Launch_resume.Strict_json _ as e) ->
          J.Object [ ("refused", J.String (Launch_resume.message e)) ]
      | Error ((Launch_resume.Refused _ | Home_unknown) as e) ->
          J.Object
            [ ("error", J.String ("RuntimeError: " ^ Launch_resume.message e)) ]
      )
  | "codex_args" ->
      words
        (Launch_resume.Arg.render
           (Launch_resume.codex_args (strs (field "args" case))))
  | "opencode2" -> (
      match
        Launch_resume.opencode2_command
          ~fresh:(field "fresh" case = J.Bool true)
          (strs (field "words" case))
      with
      | Ok w -> J.Object [ ("ok", words (Launch_resume.Arg.render w)) ]
      | Error e ->
          J.Object [ ("refused", J.String (Launch_resume.opencode2_message e)) ]
      )
  | "resumed_codex_id" ->
      opt (Launch_resume.resumed_codex_id (strs (field "argv" case)))
  | "groups" ->
      let groups, tail =
        Launch_grammar.settings_option_groups
          (resumable (str (field "kind" case)))
          ~saved:(field "saved" case = J.Bool true)
          (strs (field "argv" case))
      in
      J.List [ J.List (List.map words groups); words tail ]
  | "restriction" ->
      opt
        (Launch_grammar.restriction
           (resumable (str (field "kind" case)))
           (strs (field "words" case)))
  | "dotted" -> (
      match Launch_codex_config.dotted_key (str (field "key" case)) with
      | Some p -> words p
      | None -> J.String "unsupported")
  | "refusal" ->
      let preset =
        Option.get (Launch_agent.Preset.of_string (str (field "kind" case)))
      in
      opt (Launch_plan.refusal preset (strs (field "tokens" case)))
  | "tables" ->
      let sorted l = words (List.sort compare l) in
      J.Object
        (List.map
           (fun kind ->
             let table = Launch_grammar.table kind in
             let categories =
               List.fold_left
                 (fun acc (_, c) -> if List.mem c acc then acc else acc @ [ c ])
                 [] table
             in
             ( Launch_agent.Resumable.to_string kind,
               J.Object
                 [
                   ( "categories",
                     J.Object
                       (List.map
                          (fun c ->
                            ( Launch_grammar.category_name c,
                              sorted
                                (List.filter_map
                                   (fun (n, c') ->
                                     if c = c' then Some n else None)
                                   table) ))
                          categories) );
                   ("restrictive", sorted (Launch_grammar.restrictive kind));
                   ("subcommands", sorted (Launch_grammar.subcommands kind));
                 ] ))
           [ Claude; Codex; Opencode; Gemini; Agy; Vibe; Copilot ])
  | "toml" -> (
      let module T = Launch_toml in
      let rec tag = function
        | T.String s -> J.Object [ ("s", J.String s) ]
        | T.Int i -> J.Object [ ("i", J.String (string_of_int i)) ]
        | T.Float f -> J.Object [ ("f", J.String (T.inline (T.Float f))) ]
        | T.Bool b -> J.Object [ ("b", J.Bool b) ]
        | (T.Datetime _ | T.Date _ | T.Time _) as v ->
            J.Object
              [
                ( (match v with
                  | T.Datetime _ -> "dt"
                  | T.Date _ -> "d"
                  | _ -> "t"),
                  J.String (T.inline v) );
              ]
        | T.Array l -> J.List (List.map tag l)
        | T.Table fields ->
            J.Object
              [
                ( "tbl",
                  J.List
                    (List.map
                       (fun (k, v) -> J.List [ J.String k; tag v ])
                       fields) );
              ]
      in
      match T.loads (str (field "text" case)) with
      | Ok fields -> tag (T.Table fields)
      | Error T.Invalid -> J.Object [ ("error", J.String "invalid") ]
      | Error T.Unsupported -> J.Object [ ("error", J.String "unsupported") ])
  | "catalogue" ->
      J.Object
        (List.map
           (function
             | Ok (p, argv) -> (Launch_agent.Preset.to_string p, words argv)
             | Error Launch_plan.Invalid_argument -> ("?", J.String "invalid"))
           (Launch_plan.catalogue install))
  | "profile" -> (
      match
        Launch_resume.build_resume_profile install fs ~kind:(field "kind" case)
          ~saved_argv:(field "savedArgv" case)
          ~conversation_id:(field "conversationId" case)
      with
      | Ok (_, json) -> J.Object [ ("ok", json) ]
      | Error e ->
          J.Object [ ("error", J.String (Launch_resume.profile_message e)) ])
  | "snapshot" -> (
      match
        Launch_resume.build_resume_snapshot install fs
          ~launchers:(field "launchers" case)
          ~descriptors:(field "descriptors" case)
      with
      | Ok json -> J.Object [ ("ok", json) ]
      | Error e ->
          J.Object [ ("error", J.String (Launch_resume.snapshot_message e)) ])
  | "float_repr" ->
      J.String
        (J.float_repr
           (Int64.float_of_bits
              (Int64.of_string ("0x" ^ str (field "hex" case)))))
  | "json_reads" ->
      J.String
        (match J.decode (str (field "text" case)) with
        | Ok _ -> "ok"
        | Error (J.Syntax _) -> "error"
        | Error J.Too_deep -> "deep"
        | Error
            ( J.Invalid_utf8 | J.Duplicate_key _ | J.Lone_surrogate
            | J.Integer_too_large | J.Float_overflow | J.Non_finite ) ->
            "strict")
  | op -> failwith ("unknown op " ^ op)

let () =
  let source_dir = Sys.argv.(1) in
  let hooks =
    let ic = open_in_bin (Filename.concat source_dir "agent-hooks.json") in
    let text = really_input_string ic (in_channel_length ic) in
    close_in ic;
    match J.decode text with
    | Ok v -> v
    | Error _ -> failwith "agent-hooks.json"
  in
  let install =
    match Launch_install.load ~env:Sys.getenv_opt ~source_dir ~hooks with
    | Ok i -> i
    | Error e -> failwith (Launch_install.error_message e)
  in
  let fs = Launch_fs.real ~env:Sys.getenv_opt in
  try
    while true do
      let line = input_line stdin in
      let result =
        match J.decode line with
        | Ok case -> (
            try run install fs case
            with Failure m -> J.Object [ ("probe_error", J.String m) ])
        | Error _ -> J.Object [ ("probe_error", J.String "bad case") ]
      in
      print_string (J.encode ~ensure_ascii:false J.Compact result);
      print_char '\n'
    done
  with End_of_file -> ()
