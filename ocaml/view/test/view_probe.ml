(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test-only probe for tests/view-core-differential.test.ts: reads one JSON
   request on stdin ({"home", "conf", "now", "token", "static", "monaco",
   "ops": [...]}), runs each operation through mesh_view and prints a JSON
   list of results, in the shape the test's Python side prints for view.py,
   codeview.py and browse.py. The capability parser and the HMAC are
   test-only stand-ins for View_capability (server authentication). *)

module P = View_path
module V = View_policy
module R = View_render
module J = View_json

let of_hex h = String.init (String.length h / 2) (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))

let err e =
  J.Object
    [ ("error", J.Int (V.status e)); ("text", match V.text e with Some t -> J.String t | None -> J.Null) ]

let hmac_hex ~key msg = Digestif.SHA256.(to_hex (hmac_string ~key msg))
let hmac_raw ~key msg = Digestif.SHA256.(to_raw_string (hmac_string ~key msg))

let () =
  let req = Yojson.Safe.from_channel stdin in
  let field k = Yojson.Safe.Util.member k req in
  let str k = Yojson.Safe.Util.to_string (field k) in
  let now_value = Yojson.Safe.Util.to_number (field "now") in
  let view_key = hmac_raw ~key:(str "token") "session-mesh/view/v2" in
  let mac mode ~expiry ~scope =
    let m = match mode with V.File -> "f" | V.Directory -> "d" in
    String.sub (hmac_hex ~key:view_key (String.concat "\000" [ "view2"; m; string_of_int expiry; scope ])) 0 32
  in
  let logs = ref [] in
  let t =
    V.configure ~home:(str "home") ~conf_dir:(str "conf") ~env:Sys.getenv_opt
      ~now:(fun () -> now_value)
      ~log:(fun l -> logs := l :: !logs)
      ()
  in
  let static_dir = str "static" in
  let read_file p = In_channel.with_open_bin p In_channel.input_all in
  let nonce = Option.get (View_code.Nonce.of_string "NONCE") in
  let parse_cap cap =
    match String.split_on_char '.' cap with
    | [ "v2"; m; exp; macv ]
      when (m = "f" || m = "d")
           && String.length exp >= 1 && String.length exp <= 12 && exp.[0] <> '0'
           && String.for_all (fun c -> c >= '0' && c <= '9') exp
           && String.length macv = 32
           && String.for_all (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) macv ->
        let expiry = int_of_string exp in
        let mode = if m = "f" then V.File else V.Directory in
        if float_of_int expiry <= now_value then `Expired
        else `Ok { V.mode; expiry; covers = (fun ~scope -> String.equal macv (mac mode ~expiry ~scope)) }
    | _ -> `Bad
  in
  let run op =
    let o k = Yojson.Safe.Util.member k op in
    let s k = Yojson.Safe.Util.to_string (o k) in
    let opt k = match o k with `Null -> None | v -> Some v in
    match s "op" with
    | "api_view" -> (
        match V.describe_request t mac (o "body") with
        | Ok d -> V.description_json d
        | Error e -> err e)
    | "api_ls" -> (
        match View_browse.request t (o "body") with
        | Ok l -> View_browse.listing_json l
        | Error e -> err e)
    | "stat" -> (
        match V.stat_target t (s "target") with
        | Ok (Some m) -> J.String m
        | Ok None -> J.Null
        | Error e -> err e)
    | "clean_bases" -> (
        match V.clean_bases t ~base:(opt "base") ~bases:(opt "bases") with
        | Ok bases -> J.List (List.map (fun b -> J.String b) bases)
        | Error e -> err e)
    | "resolve_relative" -> (
        let bases = List.map Yojson.Safe.Util.to_string (Yojson.Safe.Util.to_list (o "bases")) in
        match V.resolve_relative t (s "target") ~bases with
        | Ok p -> J.String (P.to_string p)
        | Error e -> err e)
    | "denied" -> (
        match V.denied t (P.realpath ~cwd:"/" (s "path")) with Ok b -> J.Bool b | Error e -> err e)
    | "file_scope_only" -> (
        match V.file_scope_only t (P.realpath ~cwd:"/" (s "path")) with Ok () -> J.Null | Error e -> err e)
    | "deny_account_files" ->
        V.deny_account_files t (List.map Yojson.Safe.Util.to_string (Yojson.Safe.Util.to_list (o "folders")));
        J.Null
    | "view" -> (
        let tail = s "tail" in
        let cap, rest =
          match String.index_opt tail '/' with
          | Some i -> (String.sub tail 0 i, String.sub tail (i + 1) (String.length tail - i - 1))
          | None -> (tail, "")
        in
        match parse_cap cap with
        | `Bad -> err V.Forbidden
        | `Expired ->
            J.Object
              [ ("error", J.Int 403); ("text", J.String "Link expired: reopen the document from the mesh") ]
        | `Ok cap -> (
            let ( let* ) = Result.bind in
            match
              let* admitted = V.admit t cap ~rest in
              let* located = V.locate t admitted in
              let* authorized = V.authorize t located in
              V.open_checked t authorized
            with
            | Ok opened ->
                Unix.close opened.V.fd;
                J.Object [ ("served", J.String (P.to_string opened.V.path)) ]
            | Error e -> err e))
    | "plan" -> (
        let name = s "name" in
        let content = of_hex (s "content") in
        let flag k = match o k with `Bool b -> b | _ -> false in
        let request =
          {
            R.static = flag "static"; source = flag "source"; raw = flag "raw";
            sec_fetch_dest = (match o "dest" with `String d -> Some d | _ -> None);
            is_get = true; has_range = flag "range";
          }
        in
        let body =
          {
            R.size = String.length content;
            head = lazy (String.sub content 0 (min 8192 (String.length content)));
            prefix = lazy (String.sub content 0 (min (R.diff_max_bytes + 1) (String.length content)));
          }
        in
        let page kind text csp =
          J.Object [ ("kind", J.String kind); ("csp", J.String csp); ("text", J.String text) ]
        in
        match R.plan request ~name body with
        | R.Too_large -> err V.Not_found
        | R.Stream { served; csp } ->
            J.Object
              [ ("kind", J.String "stream"); ("type", J.String (served :> string));
                ("csp", match csp with Some c -> J.String c | None -> J.Null) ]
        | R.Markdown_page ->
            page "page"
              (R.markdown_page ~template:(read_file (Filename.concat static_dir "markdown.html")) ~name
                 ~text:content nonce)
              (R.markdown_csp nonce)
        | R.Diff_page data ->
            page "page"
              (R.diff_page ~template:(read_file (Filename.concat static_dir "diff.html")) ~name ~text:data nonce)
              (R.markdown_csp nonce)
        | R.Code_page language ->
            let monaco_version =
              View_code.monaco_version
                ~loader_js:(read_file (Filename.concat static_dir "vendor/monaco/vs/loader.js"))
            in
            page "page"
              (View_code.code_page ~template:(read_file (Filename.concat static_dir "code.html")) ~monaco_version
                 ~name ~text:(View_code.decode_replace content) nonce ~language)
              (View_code.code_csp nonce ~sandbox:R.sandbox_doc)
        | R.Framed_html served ->
            J.Object [ ("kind", J.String "framed"); ("type", J.String (served :> string)); ("csp", J.String R.csp_active) ])
    | "bridge" -> (
        match R.history_bridge_offset (of_hex (s "bytes")) with Some i -> J.Int i | None -> J.Null)
    | "names" ->
        J.List
          (List.map
             (fun n ->
               let n = Yojson.Safe.Util.to_string n in
               let served = R.content_type n in
               J.List
                 [ J.String (P.suffix n); J.String (P.lower (P.suffix n)); J.String (served :> string);
                   J.Bool (R.is_inert served);
                   (match R.frame_sandbox served with Some x -> J.String x | None -> J.Null);
                   (match View_code.language_for n with Some l -> J.String l | None -> J.Null) ])
             (Yojson.Safe.Util.to_list (o "names")))
    | "paths" ->
        J.List
          (List.map
             (fun p ->
               let p = Yojson.Safe.Util.to_string p in
               J.List
                 [ J.String (P.pathlib p); J.String (P.normpath p);
                   J.String (P.expanduser ~home:(Some (str "home")) p) ])
             (Yojson.Safe.Util.to_list (o "paths")))
    | "monaco_file" -> (
        let monaco = P.realpath ~cwd:"/" (str "monaco") in
        match View_code.monaco_file ~monaco (s "tail") with
        | Ok p -> J.String (P.to_string p)
        | Error `Not_found -> J.Null
        | Error `Server_error -> J.Object [ ("error", J.Int 500); ("text", J.Null) ])
    | "monaco_version" -> J.String (View_code.monaco_version ~loader_js:(s "text"))
    | "viewlib" -> (
        match R.viewlib (s "name") with
        | Some (R.Own n) -> J.List [ J.String "own"; J.String n ]
        | Some (R.Vendored n) -> J.List [ J.String "vendor"; J.String n ]
        | None -> J.Null)
    | "constants" ->
        let strings l = J.List (List.map (fun x -> J.String x) l) in
        let pairs l = J.Object (List.map (fun (k, v) -> (k, J.String v)) l) in
        J.Object
          [
            ("deny_under_home", strings V.deny_under_home);
            ("deny_not_walked", strings (List.sort compare V.deny_not_walked));
            ("account_login_files", strings V.account_login_files);
            ("search_skip", strings (List.sort compare V.search_skip));
            ("code_lang", pairs View_code.code_lang); ("code_names", pairs View_code.code_names);
            ("csp_active", J.String R.csp_active); ("csp_static", J.String R.csp_static);
            ("markdown_csp", J.String (R.markdown_csp nonce));
            ("code_csp", J.String (View_code.code_csp nonce ~sandbox:R.sandbox_doc));
            ("view_headers", pairs R.view_headers);
            ("deny", strings (V.deny_list t));
          ]
    | "logs" -> J.List (List.rev_map (fun l -> J.String l) !logs)
    | "file_scope_all_until" -> J.Float (V.file_scope_all_until t)
    | other -> J.Object [ ("unknown", J.String other) ]
  in
  let ops = Yojson.Safe.Util.to_list (field "ops") in
  let results = List.map (fun op -> try run op with e -> J.Object [ ("exception", J.String (Printexc.to_string e)) ]) ops in
  print_string (J.dumps (J.List results))
