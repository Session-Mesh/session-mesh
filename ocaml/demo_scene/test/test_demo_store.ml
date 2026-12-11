(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Tests of the demo scene library. Historical language and storage answers
   were recorded from the Python implementation at the #585 stack base. They
   now run against the native backend, alongside malformed-store and
   concurrent-writer cases. Shared wire vectors cover the scene format. *)

open Board_ids
module J = Yojson.Safe
module Store = Demo_store.Make (Demo_file_backend)

(* ---- environment ---- *)

let repo_root =
  let rec up dir =
    if Sys.file_exists (Filename.concat dir "ocaml/dune-project") && Sys.file_exists (Filename.concat dir "static/demo-view.js") then dir
    else
      let parent = Filename.dirname dir in
      if parent = dir then failwith "repository root not found" else up parent
  in
  up (Sys.getcwd ())

let scratch =
  let d = Filename.temp_file "demo-scene-test" "" in
  Sys.remove d;
  Unix.mkdir d 0o700;
  d

let () = Unix.chdir scratch

(* Removes a tree without following links; a mode 000 directory is opened first. *)
let rec remove_tree path =
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> ()
  | { st_kind = Unix.S_DIR; _ } ->
      (try Unix.chmod path 0o700 with Unix.Unix_error _ -> ());
      Array.iter (fun f -> remove_tree (Filename.concat path f)) (try Sys.readdir path with Sys_error _ -> [||]);
      (try Unix.rmdir path with Unix.Unix_error _ -> ())
  | _ -> ( try Unix.unlink path with Unix.Unix_error _ -> ())

let () = at_exit (fun () -> Unix.chdir "/"; remove_tree scratch)
let counter = ref 0

let fresh_dir () =
  incr counter;
  let d = Filename.concat scratch (Printf.sprintf "d%d" !counter) in
  Unix.mkdir d 0o700;
  d

let write_file path text =
  let oc = open_out_bin path in
  output_string oc text;
  close_out oc

let read_file path = In_channel.with_open_bin path In_channel.input_all


(* Historical JSON stores could encode [created] as an integer or a float;
   compare those spellings as the same timestamp and ignore object key order. *)
let rec normal : J.t -> J.t = function
  | `Assoc l ->
      let field (k, v) =
        match (k, v) with
        | "created", `Int i -> (k, `Float (float_of_int i))
        | "created", `Intlit s -> (k, `Float (float_of_string s))
        | _ -> (k, normal v)
      in
      `Assoc (List.sort (fun (a, _) (b, _) -> compare a b) (List.map field l))
  | `List l -> `List (List.map normal l)
  | j -> j

let same label a b =
  if normal a <> normal b then Alcotest.failf "%s\nexpected: %s\nactual: %s" label (J.to_string a) (J.to_string b)

let get k = function `Assoc l -> List.assoc k l | _ -> Alcotest.fail "not an object"

(* ---- the scenes ---- *)

let vectors =
  let file name = J.from_file (Filename.concat (Filename.concat repo_root "ocaml/mesh_wire/test") name) in
  List.concat_map
    (fun n -> match file n with `Assoc [ _; ("cases", `List cases) ] -> cases | _ -> Alcotest.fail "vector file")
    [ "demo-scene-v0-vectors.json"; "demo-scene-v1-vectors.json"; "demo-scene-v2-vectors.json" ]

let text s = `Assoc [ ("type", `String "text"); ("text", `String s) ]
let heading s = `Assoc [ ("type", `String "heading"); ("text", `String s) ]
let card l = `Assoc [ ("type", `String "card"); ("children", `List l) ]

let v0 ?(title = "Démo") ?(theme = "dark") ~version nodes : J.t =
  `Assoc [ ("format", `String "mesh-scene-v0"); ("version", `Int version); ("title", `String title); ("theme", `String theme); ("nodes", `List nodes) ]

let v0_static ~version =
  v0 ~version
    [ card [ heading "Prototype"; `Assoc [ ("type", `String "shape"); ("text", `String "Runner → Serveur") ] ];
      `Assoc [ ("type", `String "disclosure"); ("summary", `String "More <b>"); ("children", `List [ text "a & b \"q\" 'x'" ]) ];
      `Assoc [ ("type", `String "checklist"); ("items", `List [ `String "one"; `String "two" ]) ];
      `Assoc [ ("type", `String "progress"); ("label", `String "Done"); ("value", `Int 40) ];
      `Assoc [ ("type", `String "metric"); ("label", `String "Users"); ("value", `String "12") ];
      `Assoc [ ("type", `String "status"); ("label", `String "ok"); ("state", `String "warning") ];
      `Assoc [ ("type", `String "divider") ];
      `Assoc [ ("type", `String "badge"); ("text", `String "new") ];
      `Assoc [ ("type", `String "row"); ("children", `List [ text "x"; text "y" ]) ];
      `Assoc [ ("type", `String "column"); ("children", `List []) ] ]

let interactive ?(format = 1) ~version () : J.t =
  let view = Printf.sprintf "mesh-view-v%d" format in
  let nodes = if format = 2 then [ heading "<script>x</script>"; `Assoc [ ("type", `String "gear"); ("angle", `Int 90) ] ] else [ heading "<script>x</script>" ] in
  `Assoc
    [ ("format", `String (Printf.sprintf "mesh-scene-v%d" format)); ("version", `Int version); ("title", `String "Parcours");
      ("theme", `String "light"); ("initial", `String "start");
      ( "states",
        `List
          [ `Assoc
              [ ("id", `String "start"); ("view", `Assoc [ ("format", `String view); ("nodes", `List nodes) ]);
                ("choices", `List [ `Assoc [ ("label", `String "Go"); ("target", `String "done") ] ]) ];
            `Assoc
              [ ("id", `String "done");
                ("view", `Assoc [ ("format", `String view); ("nodes", `List [ `Assoc [ ("type", `String "shape"); ("text", `String "Fin") ] ]) ]);
                ("choices", `List []) ] ] ) ]

(* ---- 1. the shared vectors, and the text predicates over every code point ---- *)

let check_vectors () =
  List.iter
    (function
      | `Assoc [ ("name", `String name); ("accepted", `Bool accepted); ("scene", scene) ] ->
          let ours = match Demo_scene.of_stored scene with Ok _ -> true | Error () -> false in
          (* These vectors were captured while the legacy implementation was available. *)
          if ours <> accepted then Alcotest.failf "vector %s: expected accepted=%b" name accepted;
          if accepted then (
            match Demo_scene.of_stored scene with
            | Ok s -> if normal (Demo_scene.to_json s) <> normal scene then Alcotest.failf "vector %s does not round-trip" name
            | Error () -> ())
      | _ -> Alcotest.fail "vector shape")
    vectors

let language_history =
  J.from_file (Filename.concat repo_root "ocaml/demo_scene/test/vectors/demo-language-history.json")

let history_field name = get name language_history

let code_points pred =
  let l = ref [] in
  for c = 0x10FFFF downto 0 do
    if not (c >= 0xD800 && c < 0xE000) then if not (pred c) then l := c :: !l
  done;
  !l

let utf8 c =
  let b = Buffer.create 4 in
  Buffer.add_utf_8_uchar b (Uchar.of_int c);
  Buffer.contents b

let check_text_predicates () =
  let py = history_field "text" in
  let ints k = List.map (function `Int i -> i | _ -> Alcotest.fail "int") (match get k py with `List l -> l | _ -> []) in
  Alcotest.(check (list int)) "_text" (ints "plain") (code_points (fun c -> Demo_scene.Text.plain ~limit:2000 (utf8 c)));
  Alcotest.(check (list int)) "_runtime_text" (ints "runtime") (code_points (fun c -> Demo_scene.Text.runtime ~limit:2000 (utf8 c)));
  Alcotest.(check (list int)) "strip" (ints "blank") (code_points (fun c -> Demo_scene.Text.nonblank (utf8 c)));
  Alcotest.(check bool) "_text counts code points" true (Demo_scene.Text.plain ~limit:3 "\xf0\x9f\x90\x98\xf0\x9f\x90\x98\xf0\x9f\x90\x98");
  Alcotest.(check bool) "_runtime_text counts bytes" false (Demo_scene.Text.runtime ~limit:3 "\xf0\x9f\x90\x98\xf0\x9f\x90\x98\xf0\x9f\x90\x98")

(* ---- 2. JSON text: floats, escapes ---- *)

let check_float_repr () =
  let st = Random.State.make [| 7 |] in
  let edge = [ 0.; -0.; 1.; 0.1; 1e15; 1e16; 1.5e16; 1e-4; 1e-5; 123456789012345678.; 5e-324; 1.7976931348623157e308; 1764500000.123456; 0.30000000000000004; 100.; 1e22; 1e21; 123456789012345.6; 9007199254740993. ] in
  let random = List.init 4000 (fun _ ->
    let bits = Random.State.bits64 st in
    let f = Int64.float_of_bits bits in
    if Float.is_finite f then f else 1.5)
  and times = List.init 1000 (fun _ -> 1.7e9 +. Random.State.float st 1e8) in
  (* every power of two: the rounding interval below it is half as wide *)
  let powers = List.init 2098 (fun i -> Float.ldexp 1. (i - 1074)) in
  let floats = edge @ powers @ random @ times in
  let floats = List.filter Float.is_finite floats in
  let py = history_field "float" in
  List.iter2
    (fun f -> function
      | `String p -> if Demo_json.float_repr f <> p then Alcotest.failf "float %h: expected %s, got %s" f p (Demo_json.float_repr f)
      | _ -> Alcotest.fail "float")
    floats (match py with `List l -> l | _ -> [])

let check_dumps () =
  let st = Random.State.make [| 11 |] in
  let strings =
    "" :: "plain" :: "quote\" back\\ nl\n tab\t cr\r bs\b ff\x0c nul\x00 us\x1f del\x7f" :: "é€\xf0\x9f\x90\x98 \xe2\x80\xa8"
    :: List.init 300 (fun _ ->
           let b = Buffer.create 16 in
           for _ = 1 to 1 + Random.State.int st 12 do
             let c = if Random.State.bool st then Random.State.int st 0x300 else Random.State.int st 0x10FFFF in
             if not (c >= 0xD800 && c < 0xE000) then Buffer.add_utf_8_uchar b (Uchar.of_int c)
           done;
           Buffer.contents b)
  in
  let py = history_field "dumps" in
  List.iter2
    (fun s -> function
      | `List [ `String a; `String u ] ->
          Alcotest.(check string) "ensure_ascii" a (Demo_json.to_string ~ascii:true (`String s));
          Alcotest.(check string) "raw" u (Demo_json.to_string ~ascii:false (`String s))
      | _ -> Alcotest.fail "dumps")
    strings (match py with `List l -> l | _ -> [])
(* ---- 3. validation: handwritten and mutated inputs ---- *)

let mutate st (j : J.t) : J.t =
  let paths = ref [] in
  let rec walk p (j : J.t) =
    paths := (List.rev p, j) :: !paths;
    match j with
    | `Assoc l -> List.iter (fun (k, v) -> walk (`K k :: p) v) l
    | `List l -> List.iteri (fun i v -> walk (`I i :: p) v) l
    | _ -> ()
  in
  walk [] j;
  let all = Array.of_list !paths in
  let path, target = all.(Random.State.int st (Array.length all)) in
  let junk () : J.t =
    match Random.State.int st 14 with
    | 0 -> `Null
    | 1 -> `Bool true
    | 2 -> `Int (-1)
    | 3 -> `Int 360
    | 4 -> `Float 1.0
    | 5 -> `String ""
    | 6 -> `String (String.make (1 + Random.State.int st 2100) 'a')
    | 7 -> `String "a\nb\tc\rd"
    | 8 -> `String "\xe2\x80\x8b zero width"
    | 9 -> `String "  "
    | 10 -> `List []
    | 11 -> `Assoc []
    | 12 -> `Int 101
    | _ -> `String "\xc2\xa0"
  in
  let rec rebuild p (j : J.t) f : J.t =
    match (p, j) with
    | [], _ -> f j
    | `K k :: rest, `Assoc l -> `Assoc (List.filter_map (fun (k', v) -> if k' = k then f_key rest v f k else Some (k', v)) l)
    | `I i :: rest, `List l -> `List (List.filteri (fun _ x -> x != `Null || true) (List.mapi (fun i' v -> if i' = i then rebuild rest v f else v) l))
    | _ -> j
  and f_key rest v f k = match rest with [] -> (match f v with `Null when false -> None | r -> Some (k, r)) | _ -> Some (k, rebuild rest v f) in
  let op = Random.State.int st 8 in
  match op with
  | 0 -> rebuild path j (fun _ -> junk ())
  | 1 -> rebuild path j (function `Assoc l -> `Assoc (("extra", `Int 1) :: l) | x -> x)
  | 2 -> rebuild path j (function `Assoc (_ :: rest) -> `Assoc rest | x -> x)
  | 3 -> rebuild path j (function `List l -> `List (l @ l @ l @ l) | x -> x)
  | 4 -> rebuild path j (function `List (x :: _ as l) -> `List (l @ List.init 25 (fun _ -> x)) | x -> x)
  | 5 -> rebuild path j (function `Assoc l -> `Assoc (List.rev l) | x -> x)
  | 6 -> rebuild path j (function `Assoc (("type", _) :: rest) -> `Assoc (("type", junk ()) :: rest) | `String _ -> `String (match Random.State.int st 5 with 0 -> "gear" | 1 -> "card" | 2 -> "zzz" | 3 -> "progress" | _ -> "dark") | x -> x)
  | _ -> rebuild path j (fun _ -> target)

let handwritten =
  [ {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"format":"mesh-scene-v0","title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[]}|} ^ " x";
    {|{"format":"mesh-scene-v0","version":-0,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1.0,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1e2,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":true,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":123456789012345678901234567890,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":-123456789012345678901234567890,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"lone \ud800 surrogate","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"pair 🐘","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[],"\ud800":1}|};
    {|{"format":"mesh-scene-v0","version":NaN,"title":"x","theme":"dark","nodes":[]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[{"type":"text","text":"a\u0000b"}]}|};
    {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[{"type":"text","text":"a b"}]}|};
    {|{"format":"mesh-scene-v2","version":1,"title":"x​","theme":"dark","initial":"a","states":[{"id":"a","view":{"format":"mesh-view-v2","nodes":[]},"choices":[]}]}|};
    {|{"format":"mesh-scene-v2","version":1,"title":"x","theme":"dark","initial":"a","states":[{"id":"a","view":{"format":"mesh-view-v2","nodes":[{"type":"text","text":"a "}]},"choices":[]}]}|};
    {|{"format":"mesh-scene-v2","version":1,"title":"x","theme":"dark","initial":"a","states":[{"id":"a","view":{"format":"mesh-view-v1","nodes":[]},"choices":[]}]}|};
    {|[]|}; {|null|}; {|"x"|}; {|{|}; ""; {|{"format":1}|};
    "{\"format\":\"mesh-scene-v0\",\"version\":1,\"title\":\"x\",\"theme\":\"dark\",\"nodes\":[]}\n";
    "\xef\xbb\xbf{\"format\":\"mesh-scene-v0\",\"version\":1,\"title\":\"x\",\"theme\":\"dark\",\"nodes\":[]}";
    "{\"format\":\"mesh-scene-v0\",\"version\":1,\"title\":\"\xff\",\"theme\":\"dark\",\"nodes\":[]}";
    {|{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[{"type":"text","text":"é"}]}|} ]

(* [nodes] text nodes of [width] characters of [ch] *)
let wide_scene ?(ch = "a") ~nodes ~width () =
  v0 ~version:1 (List.init nodes (fun _ -> text (String.concat "" (List.init width (fun _ -> ch)))))

let ml_validate text =
  match Demo_scene.Submitted.of_body text with
  | Error Not_json -> `Assoc [ ("err", `String "NotJson") ]
  | Error Body_too_large -> `Assoc [ ("err", `String "NotJson") ]
  | Ok sub -> (
      match Demo_scene.Submitted.validate sub with
      | Ok p -> `Assoc [ ("ok", Demo_scene.Proposal.to_json p) ]
      | Error e -> `Assoc [ ("err", `String "ValueError"); ("msg", `String (Demo_scene.error_message e)) ])

let validation_history =
  J.from_file (Filename.concat repo_root "ocaml/demo_scene/test/vectors/demo-validation-history.json")

let check_validation () =
  let st = Random.State.make [| 3 |] in
  let accepted = List.filter_map (function `Assoc [ _; ("accepted", `Bool true); ("scene", s) ] -> Some s | _ -> None) vectors in
  let seeds = Array.of_list (v0_static ~version:1 :: interactive ~version:1 () :: interactive ~format:2 ~version:1 () :: accepted) in
  let mutated = List.init 6000 (fun _ ->
    let base = seeds.(Random.State.int st (Array.length seeds)) in
    let m = mutate st base in
    if Random.State.int st 3 = 0 then mutate st m else m) in
  let texts =
    handwritten @ List.map J.to_string (mutated @ Array.to_list seeds)
    @ [ J.to_string (wide_scene ~nodes:30 ~width:2000 ()); J.to_string (wide_scene ~nodes:30 ~width:2001 ()) ]
  in
  let texts = List.filter (fun t -> String.length t <= Demo_scene.Submitted.body_limit) texts in
  let py = get "normal" validation_history in
  let accepted = ref 0 in
  List.iter2
    (fun t p ->
      let o = ml_validate t in
      (match p with `Assoc [ ("ok", _) ] -> incr accepted | _ -> ());
      same ("validate " ^ String.escaped (if String.length t > 300 then String.sub t 0 300 else t)) p o)
    texts (match py with `List l -> l | _ -> []);
  Printf.printf "validation: %d inputs, %d accepted in the historical fixture\n%!" (List.length texts) !accepted;
  (* over 64 KiB once encoded: only [of_json] sees them, the body limit stops a request first *)
  let big =
    [ wide_scene ~ch:"\xf0\x9f\x90\x98" ~nodes:9 ~width:2000 (); (* 72 KB *)
      wide_scene ~ch:"\xe2\x82\xac" ~nodes:11 ~width:2000 ();
      wide_scene ~nodes:30 ~width:2000 ();
      wide_scene ~nodes:33 ~width:2000 () ]
  in
  let py = get "oversize" validation_history in
  let classes =
    List.map2
      (fun j p ->
        let o = match Demo_scene.of_json j with Ok p -> `Assoc [ ("ok", Demo_scene.Proposal.to_json p) ] | Error e -> `Assoc [ ("err", `String "ValueError"); ("msg", `String (Demo_scene.error_message e)) ] in
        same "oversize" p o;
        match p with `Assoc [ ("ok", _) ] -> "ok" | _ -> (match get "msg" p with `String m -> m | _ -> "?"))
      big (match py with `List l -> l | _ -> [])
  in
  Alcotest.(check bool) "an oversize scene is seen" true (List.mem "Demo scene too large" classes && List.mem "ok" classes)

(* ---- 4. rendering ---- *)

let assets = match Demo_render.Assets.load ~dir:(Filename.concat repo_root "static") with Ok a -> a | Error m -> failwith m

let check_render () =
  let accepted = List.filter_map (function `Assoc [ _; ("accepted", `Bool true); ("scene", s) ] -> Some s | _ -> None) vectors in
  let scenes = v0_static ~version:1 :: interactive ~version:1 () :: interactive ~format:2 ~version:2 () :: accepted in
  let canonical = List.filter_map (fun s -> match Demo_scene.of_stored s with Ok sc -> Some sc | Error () -> None) scenes in
  let py = history_field "render" in
  List.iter2
    (fun sc p ->
      Alcotest.(check string) "html" (match get "render" p with `String s -> s | _ -> "") (Demo_render.render assets sc);
      Alcotest.(check string) "csp_for" (match get "csp" p with `String s -> s | _ -> "") (Demo_render.csp_for assets sc);
      Alcotest.(check string) "sandbox" (match get "sandbox" p with `String s -> s | _ -> "") (Demo_render.frame_sandbox sc))
    canonical (match py with `List l -> l | _ -> []);
  let p = history_field "csp" in
  Alcotest.(check string) "csp" (match get "csp" p with `String s -> s | _ -> "") Demo_render.csp;
  Printf.printf "render: %d scenes\n%!" (List.length canonical)

(* ---- the native store and its historical storage vectors ---- *)

type step = Op of J.t | Fs of (string -> unit)

let live l = `List (List.map (fun (n, c) -> `Assoc [ ("name", `String n); ("created", `Float c) ]) l)
let op name fields = Op (`Assoc (("op", `String name) :: fields))

let ml_next_uuid = ref 1

let new_id () =
  let n = !ml_next_uuid in
  incr ml_next_uuid;
  Option.get (Demo_state.Demo_id.of_string (Printf.sprintf "%032x" n))

let class_of : Demo_store.error -> string = function
  | Not_live -> "NotLive"
  | Demo_not_found -> "DemoNotFound"
  | Invalid _ -> "ValueError"
  | Conflict _ -> "Conflict"
  | Capacity -> "CapacityError"
  | Storage _ -> "StorageError"

let ml_run backend (o : J.t) : J.t =
  let field k = get k o in
  let opt k = match o with `Assoc l -> List.assoc_opt k l | _ -> None in
  let name = match opt "name" with Some (`String n) -> Name.of_string n | _ -> None in
  let sessions = Demo_call.live_of_rows (match opt "sessions" with Some (`List l) -> l | _ -> []) in
  let version = match opt "version" with Some (`Int i) -> Some i | _ -> None in
  let demo_id () = match field "demo_id" with `String s -> s | _ -> "" in
  let scene () = Demo_scene.Submitted.of_json (field "scene") in
  let wrap f = function
    | Ok v -> `Assoc [ ("ok", f v) ]
    | Error e -> `Assoc [ ("err", `String (class_of e)); ("msg", `String (Demo_store.error_message e)) ]
  in
  let scene_opt = function Some s -> Demo_scene.to_json s | None -> `Null in
  let name_ () = Option.get name in
  match field "op" with
  | `String "get" -> wrap scene_opt (Store.get backend sessions (name_ ()) ~version)
  | `String "revisions" -> wrap Demo_call.Response.summary (Store.revisions backend sessions (name_ ()))
  | `String "replace" -> wrap Demo_scene.to_json (Store.replace backend sessions (name_ ()) (scene ()))
  | `String "list_demos" -> wrap Demo_call.Response.rows (Store.list_demos backend sessions (name_ ()))
  | `String "create_demo" -> wrap Demo_call.Response.created (Store.create_demo backend ~new_id sessions (name_ ()) (scene ()))
  | `String "get_demo" -> wrap scene_opt (Store.get_demo backend sessions (name_ ()) ~demo_id:(demo_id ()) ~version)
  | `String "update_demo" -> wrap Demo_scene.to_json (Store.update_demo backend sessions (name_ ()) ~demo_id:(demo_id ()) (scene ()))
  | `String "demo_revisions" ->
      wrap (fun (id, s) -> Demo_call.Response.named_summary id s) (Store.demo_revisions backend sessions (name_ ()) ~demo_id:(demo_id ()))
  | `String "restore_demo" ->
      wrap Demo_scene.to_json
        (Store.restore_demo backend sessions (name_ ()) ~demo_id:(demo_id ()) ~version:(field "version") ~expected_version:(field "expected_version"))
  | `String "archives" -> wrap (fun l -> `List (List.map Demo_call.Response.archive l)) (Store.archives backend)
  | `String "delete_archive" ->
      let created = match field "created" with `Float f -> Option.get (Created.of_float f) | `Int i -> Option.get (Created.of_float (float_of_int i)) | _ -> assert false in
      let expected_current = match field "expected_current" with `Int i -> Option.get (Revision.of_int i) | _ -> assert false in
      let expected_catalog = match opt "expected_catalog" with Some (`String s) -> Demo_store.Digest.of_string s | _ -> None in
      wrap (function `Catalog -> `String "catalog" | `Legacy -> `String "legacy")
        (Store.delete_archive backend sessions ~name:(name_ ()) ~created ~expected_current ~expected_catalog)
  | _ -> Alcotest.fail "unknown op"

let run_steps steps =
  let dir = fresh_dir () in
  let backend = Demo_file_backend.of_scenes_path (Option.get (Store_path.of_string (Filename.concat dir "demo-scenes.json"))) in
  let results = ref [] in
  ml_next_uuid := 1;
  List.iter
    (fun step ->
      match step with
      | Fs f -> f dir
      | Op o -> results := ml_run backend o :: !results)
    steps;
  let files =
    List.map
      (fun f ->
        let p = Filename.concat dir f in
        (f, if Sys.file_exists p then (try J.from_string (read_file p) with _ -> `String "unparseable") else `Null))
      [ "demo-scenes.json"; "demo-catalogs.json" ]
  in
  (List.rev !results, `Assoc files)

let compare_msg (a : J.t) (b : J.t) =
  (* Historical NotLive and DemoNotFound answers carry no text. *)
  match (a, b) with
  | `Assoc [ ("err", (`String ("NotLive" | "DemoNotFound") as c)); _ ], `Assoc [ ("err", c'); _ ] -> (`Assoc [ ("err", c) ], `Assoc [ ("err", c') ])
  | _ -> (a, b)

let classes_of results =
  List.sort_uniq compare
    (List.map (function `Assoc (("ok", _) :: _) -> "ok" | `Assoc (("err", `String c) :: _) -> c | _ -> "?") results)

let a = ("alpha", 1764500000.5)
let a' = ("alpha", 1764500999.25)
let b = ("beta", 1764500001.0)
let sess l = ("sessions", live l)
let n name = ("name", `String name)
let id_of_counter i = `String (Printf.sprintf "%032x" i)

let scenario_single =
  [ op "get" [ n "alpha"; sess [] ];
    op "get" [ n "alpha"; sess [ a ] ];
    op "get" [ n "alpha"; sess [ a ]; ("version", `Int (-1)) ];
    op "revisions" [ n "alpha"; sess [ a ] ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:1 []) ];
    op "replace" [ n "alpha"; sess []; ("scene", v0 ~version:0 []) ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", `Assoc []) ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", v0_static ~version:0) ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", v0_static ~version:0) ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", interactive ~version:1 ()) ];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", interactive ~format:2 ~version:2 ()) ];
    op "get" [ n "alpha"; sess [ a ] ];
    op "get" [ n "alpha"; sess [ a ]; ("version", `Int 1) ];
    op "get" [ n "alpha"; sess [ a ]; ("version", `Int 0) ];
    op "get" [ n "alpha"; sess [ a ]; ("version", `Int 99) ];
    op "revisions" [ n "alpha"; sess [ a ] ];
    (* another incarnation of the same name starts from nothing *)
    op "get" [ n "alpha"; sess [ a' ] ];
    op "replace" [ n "alpha"; sess [ a' ]; ("scene", v0 ~version:0 [ text "second" ]) ];
    op "revisions" [ n "alpha"; sess [ a' ] ];
    op "revisions" [ n "alpha"; sess [ a ] ];
    op "replace" [ n "beta"; sess [ a; b; ("junk", 1.0) ]; ("scene", v0 ~version:123456789012345 []) ];
    op "replace" [ n "beta"; sess [ b ]; ("scene", `Assoc [ ("format", `String "mesh-scene-v0"); ("version", `Intlit "123456789012345678901234567890"); ("title", `String "x"); ("theme", `String "dark"); ("nodes", `List []) ]) ];
    op "archives" [];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a')); ("expected_current", `Int 1); sess [ a' ] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 0); sess [ a' ] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 3); sess [ a' ] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 3); sess [ a' ]; ("expected_catalog", `String (String.make 64 'a')) ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 3); sess [ a' ] ];
    op "archives" [] ]

let scenario_catalog =
  let create i scene = op "create_demo" [ n "alpha"; sess [ a ]; ("scene", scene); ("i", `Int i) ] in
  [ op "list_demos" [ n "alpha"; sess [ a ] ];
    create 0 (v0 ~version:1 []);
    create 0 (v0 ~version:0 []);
    op "create_demo" [ n "alpha"; sess []; ("scene", v0 ~version:0 []) ];
    op "create_demo" [ n "alpha"; sess []; ("scene", v0 ~version:1 []) ];
    create 1 (v0 ~version:0 [ text "one" ]);
    create 2 (interactive ~version:0 ());
    op "list_demos" [ n "alpha"; sess [ a ] ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1) ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1) ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 0) ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 7) ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 77) ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String "nonsense") ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String (String.uppercase_ascii (Printf.sprintf "%032x" 255))) ];
    op "get_demo" [ n "alpha"; sess []; ("demo_id", `String "legacy") ];
    op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String "legacy") ];
    op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("scene", v0 ~version:1 [ text "two" ]) ];
    op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("scene", v0 ~version:1 [ text "stale" ]) ];
    op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 9); ("scene", v0 ~version:1 []) ];
    op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String "bad"); ("scene", `Null) ];
    op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String "legacy"); ("scene", v0 ~version:0 [ text "legacy" ]) ];
    op "demo_revisions" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1) ];
    op "demo_revisions" [ n "alpha"; sess [ a ]; ("demo_id", `String "legacy") ];
    op "demo_revisions" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 5) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 2) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 2) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 9); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 0); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `String "1"); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Bool true); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Float 1.0); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 9007199254740992) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int (-1)); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Float 1.5); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 0) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Bool true) ];
    op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", `String "legacy"); ("version", `Int 1); ("expected_version", `Int 3) ];
    op "restore_demo" [ n "alpha"; sess []; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 3) ];
    op "archives" [];
    op "replace" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:0 []) ];
    op "list_demos" [ n "alpha"; sess [ a ] ];
    op "archives" [];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 1); sess [ a ] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 1); sess [] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 0); sess [] ];
    op "delete_archive" [ n "alpha"; ("created", `Float (snd a)); ("expected_current", `Int 1); sess [] ] ]

(* demos per session: the single scene counts as one of the eight *)
let scenario_capacity =
  [ op "replace" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:0 []) ] ]
  @ List.init 9 (fun i -> op "create_demo" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:0 [ text (string_of_int i) ]) ])
  @ [ op "list_demos" [ n "alpha"; sess [ a ] ] ]
  @ List.init 66 (fun i -> op "update_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("scene", v0 ~version:(i + 1) [ text (string_of_int i) ]) ])
  @ List.init 66 (fun i -> op "replace" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:(i + 1) []) ])
  @ [ op "demo_revisions" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1) ];
      op "restore_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("version", `Int 1); ("expected_version", `Int 64) ] ]

(* sessions and catalogs per file, then the byte size of the files *)
let scenario_files =
  let name i = Printf.sprintf "s%03d" i in
  let session i = (name i, 1764500000. +. float_of_int i) in
  List.init 102 (fun i -> op "replace" [ n (name i); sess [ session i ]; ("scene", v0 ~version:0 []) ])
  @ List.init 102 (fun i -> op "create_demo" [ n (name i); sess [ session i ]; ("scene", v0 ~version:0 []) ])

(* each session holds about 60 KB twice: the 8 MiB file is reached before the 100 sessions *)
let scenario_size =
  let big i = v0 ~version:i (List.init 30 (fun k -> text (String.make 2000 (Char.chr (Char.code 'a' + (k mod 26)))))) in
  List.concat
    (List.init 80 (fun i ->
         let s = (Printf.sprintf "big%d" i, 1764500000. +. float_of_int i) in
         [ op "replace" [ n (fst s); sess [ s ]; ("scene", big 0) ]; op "replace" [ n (fst s); sess [ s ]; ("scene", big 1) ] ]))
  @ [ op "replace" [ n "small"; sess [ ("small", 1.) ]; ("scene", v0 ~version:0 []) ]; op "archives" [] ]

let setup_file file text ?(mode = 0o600) dir =
  let p = Filename.concat dir file in
  (try Sys.remove p with Sys_error _ -> ());
  write_file p text;
  Unix.chmod p mode

let good_scene_entry =
  {|{"name":"alpha","created":1764500000.5,"revisions":[{"format":"mesh-scene-v0","version":0,"title":"Demo","theme":"dark","nodes":[]},{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[]}]}|}

let scenes_text entry = {|{"format":1,"scenes":{"["alpha",1764500000.5]":|} ^ entry ^ "}}"
let scenes_text entry = Printf.sprintf {|{"format":1,"scenes":{"[\"alpha\",1764500000.5]":%s}}|} entry

let probe_ops = [ op "get" [ n "alpha"; sess [ a ] ]; op "list_demos" [ n "alpha"; sess [ a ] ]; op "get_demo" [ n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1) ]; op "replace" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:1 []) ]; op "create_demo" [ n "alpha"; sess [ a ]; ("scene", v0 ~version:0 []) ]; op "archives" [] ]

let storage_scenarios =
  let scenes = "demo-scenes.json" and catalogs = "demo-catalogs.json" in
  let case label setup = (label, List.map (fun s -> s) (Fs setup :: probe_ops)) in
  let good_catalog = Printf.sprintf {|{"format":1,"catalogs":{"[\"alpha\",1764500000.5]":{"name":"alpha","created":1764500000.5,"demos":{"%s":[{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[]}]}}}}|} (Printf.sprintf "%032x" 1) in
  [ case "valid scenes file" (setup_file scenes (scenes_text good_scene_entry));
    case "valid catalog" (setup_file catalogs good_catalog);
    case "scenes: not JSON" (setup_file scenes "nope");
    case "scenes: empty" (setup_file scenes "");
    case "scenes: wrong mode" (setup_file scenes ~mode:0o644 (scenes_text good_scene_entry));
    case "scenes: wrong format" (setup_file scenes {|{"format":2,"scenes":{}}|});
    case "scenes: format true" (setup_file scenes {|{"format":true,"scenes":{}}|});
    case "scenes: format 1.0" (setup_file scenes {|{"format":1.0,"scenes":{}}|});
    case "scenes: extra key" (setup_file scenes {|{"format":1,"scenes":{},"x":1}|});
    case "scenes: bad key" (setup_file scenes (Printf.sprintf {|{"format":1,"scenes":{"nope":%s}}|} good_scene_entry));
    case "scenes: chain broken"
      (setup_file scenes
         (scenes_text
            {|{"name":"alpha","created":1764500000.5,"revisions":[{"format":"mesh-scene-v0","version":0,"title":"Demo","theme":"dark","nodes":[]},{"format":"mesh-scene-v0","version":5,"title":"x","theme":"dark","nodes":[]}]}|}));
    case "scenes: single revision at 7"
      (setup_file scenes
         (scenes_text {|{"name":"alpha","created":1764500000.5,"revisions":[{"format":"mesh-scene-v0","version":7,"title":"Demo","theme":"dark","nodes":[]}]}|}));
    case "scenes: no revision" (setup_file scenes (scenes_text {|{"name":"alpha","created":1764500000.5,"revisions":[]}|}));
    case "scenes: invalid scene" (setup_file scenes (scenes_text {|{"name":"alpha","created":1764500000.5,"revisions":[{"format":"x"}]}|}));
    case "scenes: created as an integer"
      (setup_file scenes
         (Printf.sprintf {|{"format":1,"scenes":{"[\"alpha\",1764500000.0]":{"name":"alpha","created":1764500000,"revisions":[{"format":"mesh-scene-v0","version":0,"title":"Demo","theme":"dark","nodes":[]}]}}}|}));
    case "scenes: a directory" (fun dir -> let p = Filename.concat dir scenes in (try Sys.remove p with Sys_error _ -> ()); Unix.mkdir p 0o700);
    case "scenes: a symbolic link" (fun dir ->
        write_file (Filename.concat dir "target.json") (scenes_text good_scene_entry);
        Unix.chmod (Filename.concat dir "target.json") 0o600;
        let p = Filename.concat dir scenes in
        (try Sys.remove p with Sys_error _ -> ());
        Unix.symlink (Filename.concat dir "target.json") p);
    case "scenes: a hard link" (fun dir ->
        setup_file scenes (scenes_text good_scene_entry) dir;
        Unix.link (Filename.concat dir scenes) (Filename.concat dir "other.json"));
    case "scenes: too large" (setup_file scenes (String.make (8 * 1024 * 1024 + 1) ' '));
    case "scenes: duplicate key" (setup_file scenes (Printf.sprintf {|{"format":1,"scenes":{},"scenes":{"[\"alpha\",1764500000.5]":%s}}|} good_scene_entry));
    case "catalog: not JSON" (setup_file catalogs "nope");
    case "catalog: wrong mode" (setup_file catalogs ~mode:0o666 good_catalog);
    case "catalog: bad top level" (setup_file catalogs {|{"format":1}|});
    case "catalog: first revision not 1"
      (setup_file catalogs
         (Printf.sprintf {|{"format":1,"catalogs":{"[\"alpha\",1764500000.5]":{"name":"alpha","created":1764500000.5,"demos":{"%032x":[{"format":"mesh-scene-v0","version":2,"title":"x","theme":"dark","nodes":[]}]}}}}|} 1));
    case "catalog: bad demo id"
      (setup_file catalogs
         {|{"format":1,"catalogs":{"[\"alpha\",1764500000.5]":{"name":"alpha","created":1764500000.5,"demos":{"XYZ":[{"format":"mesh-scene-v0","version":1,"title":"x","theme":"dark","nodes":[]}]}}}}|});
    case "catalog: no demo"
      (setup_file catalogs {|{"format":1,"catalogs":{"[\"alpha\",1764500000.5]":{"name":"alpha","created":1764500000.5,"demos":{}}}}|});
    case "catalog: not an object" (setup_file catalogs {|{"format":1,"catalogs":[]}|});
    case "directory: wrong mode" (fun dir -> setup_file scenes (scenes_text good_scene_entry) dir; Unix.chmod dir 0o755);
    case "lock: a symbolic link" (fun dir ->
        write_file (Filename.concat dir "elsewhere") "";
        Unix.symlink (Filename.concat dir "elsewhere") (Filename.concat dir "demo-scenes.json.lock"));
    case "lock: wrong mode" (fun dir -> write_file (Filename.concat dir "demo-scenes.json.lock") ""; Unix.chmod (Filename.concat dir "demo-scenes.json.lock") 0o644);
    case "lock: a hard link" (fun dir ->
        let l = Filename.concat dir "demo-scenes.json.lock" in
        write_file l "";
        Unix.chmod l 0o600;
        Unix.link l (Filename.concat dir "again")) ]

let restore_perms dir = try Unix.chmod dir 0o700 with Unix.Unix_error _ -> ()


(* Independent native processes race to replace the same scene at revision 0:
   the one lock lets exactly one win. *)
let check_race () =
  let dir = fresh_dir () in
  let backend = Demo_file_backend.of_scenes_path (Option.get (Store_path.of_string (Filename.concat dir "demo-scenes.json"))) in
  let o = `Assoc [ ("op", `String "replace"); n "alpha"; sess [ a ]; ("scene", v0 ~version:0 [ text "race" ]) ] in
  let children =
    List.init 8 (fun i ->
        let r, w = Unix.pipe () in
        match Unix.fork () with
        | 0 ->
            Unix.close r;
            Unix.sleepf (0.02 +. (0.01 *. float_of_int i));
            let answer = J.to_string (ml_run backend o) in
            ignore (Unix.write_substring w answer 0 (String.length answer));
            Unix._exit 0
        | pid ->
            Unix.close w;
            (pid, r))
  in
  let from_children =
    List.map
      (fun (pid, r) ->
        let ic = Unix.in_channel_of_descr r in
        let text = In_channel.input_all ic in
        close_in ic;
        ignore (Unix.waitpid [] pid);
        J.from_string text)
      children
  in
  let answers = from_children in
  let winners = List.filter (function `Assoc (("ok", _) :: _) -> true | _ -> false) answers in
  let losers = List.filter (function `Assoc (("err", `String "Conflict") :: _) -> true | _ -> false) answers in
  Alcotest.(check int) "one winner" 1 (List.length winners);
  Alcotest.(check int) "the others conflict" 7 (List.length losers);
  let after = ml_run backend (`Assoc [ ("op", `String "revisions"); n "alpha"; sess [ a ] ]) in
  same "one revision written" (`Assoc [ ("ok", `Assoc [ ("format", `String "mesh-scene-v0"); ("current", `Int 1); ("versions", `List [ `Int 0; `Int 1 ]) ]) ]) after

let check_native_scenario ~expect label steps =
  let results, _files = run_steps steps in
  let seen = classes_of results in
  List.iter
    (fun c ->
      if not (List.mem c seen) then
        Alcotest.failf "%s: no step answered %s (answers: %s)" label c (String.concat "," seen))
    expect

let check_history_vectors () =
  (* The size scenario would add two 8 MiB responses to the fixture; its
     capacity and boundary assertions run in check_native_scenario and
     check_boundaries instead. *)
  let path = Filename.concat repo_root "ocaml/demo_scene/test/vectors/demo-store-history.json" in
  let scenarios =
    [ ("single", scenario_single); ("catalog", scenario_catalog);
      ("capacity", scenario_capacity); ("files", scenario_files) ]
    @ storage_scenarios
  in
  match J.from_file path with
  | `Assoc [ ("format", `Int 1); ("cases", `List cases) ] ->
      List.iter
        (function
          | `Assoc [ ("name", `String name); ("results", `List expected); ("files", expected_files) ] ->
              let steps = List.assoc name scenarios in
              let actual, actual_files = run_steps steps in
              Alcotest.(check int) (name ^ ": result count") (List.length expected) (List.length actual);
              List.iteri
                (fun i (want, got) ->
                  let want, got = compare_msg want got in
                  same (Printf.sprintf "%s: step %d" name i) want got)
                (List.combine expected actual);
              same (name ^ ": files") expected_files actual_files
          | _ -> Alcotest.fail "historical vector case")
        cases
  | _ -> Alcotest.fail "historical vector file"

(* ---- typed invariants ---- *)

let check_types () =
  let ok = function Ok x -> x | Error _ -> Alcotest.fail "expected Ok" in
  (* a version beyond the integers is a conflict, never a stored version *)
  let beyond =
    ok (Demo_scene.of_json (`Assoc [ ("format", `String "mesh-scene-v0"); ("version", `Intlit "99999999999999999999"); ("title", `String "x"); ("theme", `String "dark"); ("nodes", `List []) ]))
  in
  (match beyond.seen with Beyond d -> Alcotest.(check string) "digits" "99999999999999999999" d | Seen _ -> Alcotest.fail "beyond");
  (* a stored version that is not an OCaml integer is refused rather than wrapped *)
  Alcotest.(check bool) "stored huge" true
    (Demo_scene.of_stored (`Assoc [ ("format", `String "mesh-scene-v0"); ("version", `Intlit "99999999999999999999"); ("title", `String "x"); ("theme", `String "dark"); ("nodes", `List []) ]) = Error ());
  Alcotest.(check bool) "demo id" true (Demo_state.Demo_id.of_string (String.make 32 'a') <> None && Demo_state.Demo_id.of_string (String.make 32 'A') = None && Demo_state.Demo_id.of_string "abc" = None);
  let r = Demo_state.Demo_id.random () in
  Alcotest.(check bool) "random id" true (Demo_state.Demo_id.of_string (Demo_state.Demo_id.to_string r) <> None && r <> Demo_state.Demo_id.random ());
  Alcotest.(check bool) "digest" true (Demo_store.Digest.of_string (String.make 64 'f') <> None && Demo_store.Digest.of_string (String.make 63 'f') = None);
  (* the history: consecutive, bounded *)
  let scene v = ok (Demo_scene.of_stored (v0 ~version:v [])) in
  Alcotest.(check bool) "history gap" true (Demo_state.History.of_list ~first_is_one:false [ scene 0; scene 2 ] = None);
  Alcotest.(check bool) "history first" true (Demo_state.History.of_list ~first_is_one:true [ scene 0 ] = None);
  Alcotest.(check bool) "history empty" true (Demo_state.History.of_list ~first_is_one:false [] = None);
  let h = Option.get (Demo_state.History.of_list ~first_is_one:false (List.init 64 scene)) in
  Alcotest.(check bool) "history full" true (Demo_state.History.append h (scene 64) = Error `Full);
  (* the sessions list *)
  let live = Demo_call.live_of_rows [ `Assoc [ ("name", `String "x"); ("created", `Bool true) ]; `Assoc [ ("name", `String "y"); ("created", `Float Float.nan) ]; `Int 3; `Assoc [ ("name", `String "z"); ("created", `Int 2) ] ] in
  Alcotest.(check bool) "live rows" true
    (Board_state.Live.resolve live (Option.get (Name.of_string "x")) = None
    && Board_state.Live.resolve live (Option.get (Name.of_string "y")) = None
    && Board_state.Live.resolve live (Option.get (Name.of_string "z")) <> None);
  (* the bodies *)
  Alcotest.(check bool) "restore body" true
    (match Demo_call.Restore.of_body {|{"demo_id":"x","version":"1","expected_version":2}|} with Ok { demo_id = "x"; _ } -> true | _ -> false);
  Alcotest.(check bool) "restore extra key" true (Demo_call.Restore.of_body {|{"demo_id":"x","version":1,"expected_version":2,"a":1}|} = Error `Invalid);
  Alcotest.(check bool) "restore demo_id not a string" true (Demo_call.Restore.of_body {|{"demo_id":1,"version":1,"expected_version":2}|} = Error `Invalid);
  Alcotest.(check bool) "restore too large" true (Demo_call.Restore.of_body (String.make 257 ' ') = Error `Too_large);
  Alcotest.(check bool) "open body" true (Demo_call.Open_named.of_body {|{"demo_id":"abc"}|} = Ok "abc");
  Alcotest.(check bool) "open body too large" true (Demo_call.Open_named.of_body (String.make 129 ' ') = Error `Too_large);
  Alcotest.(check bool) "scene body too large" true (Demo_scene.Submitted.of_body (String.make 65537 ' ') = Error Body_too_large)

(* ---- review follow-ups: boundaries of the revision and of the size ---- *)

let check_float_spellings () =
  (* the closest decimal does not read back for these; Python's repr takes its neighbour *)
  Alcotest.(check string) "2^-24" "5.960464477539063e-08" (Demo_json.float_repr (Float.ldexp 1. (-24)));
  Alcotest.(check string) "2^89" "6.189700196426902e+26" (Demo_json.float_repr (Float.ldexp 1. 89));
  Alcotest.(check string) "timestamp" "1764500000.5" (Demo_json.float_repr 1764500000.5);
  Alcotest.(check string) "persisted key" {|["alpha",6.189700196426902e+26]|}
    (Demo_state.key_string (Demo_state.key (Option.get (Name.of_string "alpha")) (Option.get (Created.of_float (Float.ldexp 1. 89)))))

let check_bodies () =
  let bom = "\xef\xbb\xbf" in
  Alcotest.(check bool) "restore body with a BOM" true
    (match Demo_call.Restore.of_body (bom ^ {|{"demo_id":"x","version":1,"expected_version":2}|}) with Ok { demo_id = "x"; _ } -> true | _ -> false);
  Alcotest.(check bool) "open body with a BOM" true (Demo_call.Open_named.of_body (bom ^ {|{"demo_id":"abc"}|}) = Ok "abc");
  Alcotest.(check bool) "the limit counts the BOM" true (Demo_call.Open_named.of_body (bom ^ String.make 126 ' ') = Error `Too_large);
  let scene v = `Assoc [ ("format", `String "mesh-scene-v0"); ("version", v); ("title", `String "x"); ("theme", `String "dark"); ("nodes", `List []) ] in
  let seen = function Ok { Demo_scene.Proposal.seen = Seen _; _ } -> true | _ -> false in
  Alcotest.(check bool) "Intlit 0 is a revision" true (seen (Demo_scene.of_json (scene (`Intlit "0"))));
  Alcotest.(check bool) "Intlit 1.0 refused" true (Demo_scene.of_json (scene (`Intlit "1.0")) = Error Invalid);
  Alcotest.(check bool) "Intlit 007 refused" true (Demo_scene.of_json (scene (`Intlit "007")) = Error Invalid);
  Alcotest.(check bool) "Intlit empty refused" true (Demo_scene.of_json (scene (`Intlit "")) = Error Invalid);
  Alcotest.(check bool) "a huge integer is beyond" true
    (match Demo_scene.of_json (scene (`Intlit "123456789012345678901234567890")) with Ok { seen = Beyond _; _ } -> true | _ -> false)

(* A stored scene at [version], padded to [size] bytes once encoded. *)
let sized_scene ~version ~size =
  let build pad =
    let t k = text (String.make k 'a') in
    let group n = card (List.init n (fun _ -> t 2000)) in
    v0 ~version [ group 11; group 11; card (List.init 10 (fun _ -> t 2000) @ [ t pad ]) ]
  in
  let base = String.length (Demo_json.to_string ~ascii:false (build 1)) in
  build (1 + size - base)

let boundary_store ~entry =
  let dir = fresh_dir () in
  write_file (Filename.concat dir "demo-scenes.json") (scenes_text (J.to_string entry));
  Unix.chmod (Filename.concat dir "demo-scenes.json") 0o600;
  (dir, Demo_file_backend.of_scenes_path (Option.get (Store_path.of_string (Filename.concat dir "demo-scenes.json"))))

let entry_of scene = `Assoc [ ("name", `String "alpha"); ("created", `Float (snd a)); ("revisions", `List [ scene ]) ]

let replace_result backend scene =
  match ml_run backend (`Assoc [ ("op", `String "replace"); n "alpha"; sess [ a ]; ("scene", scene) ]) with
  | `Assoc [ ("ok", _) ] -> "ok"
  | `Assoc (("err", `String e) :: _) -> e
  | _ -> Alcotest.fail "replace"

let check_boundaries () =
  (* a successor revision can add a digit: 65 536 bytes at revision 9, 65 537 at revision 10 *)
  let at_limit = sized_scene ~version:9 ~size:65536 and under = sized_scene ~version:9 ~size:65535 in
  Alcotest.(check int) "size of the fixture" 65536 (String.length (Demo_json.to_string ~ascii:false at_limit));
  let dir, backend = boundary_store ~entry:(entry_of at_limit) in
  let file = Filename.concat dir "demo-scenes.json" in
  let before = read_file file in
  Alcotest.(check string) "successor over the limit" "ValueError" (replace_result backend at_limit);
  Alcotest.(check string) "file unchanged" before (read_file file);
  let _, backend = boundary_store ~entry:(entry_of under) in
  Alcotest.(check string) "successor at the limit" "ok" (replace_result backend under);
  (* the same, through the named demos: the restore of a stored revision *)
  let history = List.init 8 (fun i -> v0 ~version:(i + 1) []) @ [ sized_scene ~version:9 ~size:65536 ] in
  let catalog =
    Printf.sprintf {|{"format":1,"catalogs":{"[\"alpha\",%s]":{"name":"alpha","created":%s,"demos":{"%032x":%s}}}}|}
      (Demo_json.float_repr (snd a)) (Demo_json.float_repr (snd a)) 1 (J.to_string (`List history))
  in
  let dir = fresh_dir () in
  write_file (Filename.concat dir "demo-catalogs.json") catalog;
  Unix.chmod (Filename.concat dir "demo-catalogs.json") 0o600;
  let backend = Demo_file_backend.of_scenes_path (Option.get (Store_path.of_string (Filename.concat dir "demo-scenes.json"))) in
  let update scene = match ml_run backend (`Assoc [ ("op", `String "update_demo"); n "alpha"; sess [ a ]; ("demo_id", id_of_counter 1); ("scene", scene) ]) with
    | `Assoc [ ("ok", _) ] -> "ok" | `Assoc (("err", `String e) :: _) -> e | _ -> Alcotest.fail "update" in
  Alcotest.(check string) "demo successor over the limit" "ValueError" (update (sized_scene ~version:9 ~size:65536));
  (* the revision type: the successor of the largest integer would wrap *)
  let top = Int.max_int in
  let _, backend = boundary_store ~entry:(entry_of (v0 ~version:top [])) in
  Alcotest.(check string) "successor of max_int" "CapacityError" (replace_result backend (v0 ~version:top []));
  let _, backend = boundary_store ~entry:(entry_of (v0 ~version:(top - 1) [])) in
  Alcotest.(check string) "successor to max_int" "ok" (replace_result backend (v0 ~version:(top - 1) []));
  Alcotest.(check string) "and no further" "CapacityError" (replace_result backend (v0 ~version:top []))

(* the session is checked before and after the call *)
let check_guard () =
  let id n = { Board_state.Identity.name = Option.get (Name.of_string n); created = Option.get (Created.of_float 5.) } in
  let other = { (id "n") with created = Option.get (Created.of_float 6.) } in
  let name = Option.get (Name.of_string "n") and created = Option.get (Created.of_float 5.) in
  let lists = ref [ Board_state.Live.of_sessions [ id "n" ]; Board_state.Live.of_sessions [ id "n" ] ] in
  let list_sessions () = match !lists with x :: rest -> lists := rest; x | [] -> Alcotest.fail "listed too often" in
  Alcotest.(check bool) "same session" true (Demo_call.guarded ~list_sessions ~name ~expected:(Some created) (fun _ -> Ok 1) = Ok 1);
  lists := [ Board_state.Live.of_sessions [ id "n" ]; Board_state.Live.of_sessions [ other ] ];
  Alcotest.(check bool) "replaced during" true (Demo_call.guarded ~list_sessions ~name ~expected:(Some created) (fun _ -> Ok 1) = Error Session_replaced);
  lists := [ Board_state.Live.of_sessions [ other ] ];
  Alcotest.(check bool) "replaced before" true (Demo_call.guarded ~list_sessions ~name ~expected:(Some created) (fun _ -> Ok 1) = Error Session_replaced);
  lists := [ Board_state.Live.of_sessions [ id "n" ] ];
  Alcotest.(check bool) "a failure skips the second listing" true
    (Demo_call.guarded ~list_sessions ~name ~expected:(Some created) (fun _ -> Error Demo_store.Capacity) = Error (Failed Capacity));
  lists := [ Board_state.Live.of_sessions [ id "n" ]; Board_state.Live.of_sessions [] ];
  Alcotest.(check bool) "gone without an expected incarnation" true (Demo_call.guarded ~list_sessions ~name ~expected:None (fun _ -> Ok 1) = Error Session_replaced);
  Alcotest.(check (pair int string)) "status" (507, "Demo capacity reached") (Demo_call.status (Failed Capacity));
  Alcotest.(check (pair int string)) "conflict text" (409, "Demo version out of date") (Demo_call.status (Failed (Conflict Version)));
  Alcotest.(check (pair int string)) "named conflict text" (409, "Session still active") (Demo_call.status (Failed (Conflict Session_active)))

let () =
  Alcotest.run "demo_scene"
    [ ("language", [ Alcotest.test_case "shared vectors" `Quick check_vectors;
                       Alcotest.test_case "historical text predicates" `Slow check_text_predicates;
                       Alcotest.test_case "historical float spellings" `Quick check_float_repr;
                       Alcotest.test_case "historical JSON escapes" `Quick check_dumps;
                       Alcotest.test_case "historical validation mutations" `Slow check_validation;
                       Alcotest.test_case "historical render, CSP and sandbox" `Quick check_render;
                       Alcotest.test_case "historical storage vectors" `Slow check_history_vectors ]);
      ( "storage scenarios",
        [ Alcotest.test_case "single scene" `Slow (fun () -> check_native_scenario ~expect:[ "ok"; "Conflict"; "NotLive"; "ValueError" ] "single" scenario_single);
          Alcotest.test_case "named demos" `Slow (fun () -> check_native_scenario ~expect:[ "ok"; "Conflict"; "NotLive"; "ValueError"; "DemoNotFound" ] "catalog" scenario_catalog);
          Alcotest.test_case "capacity of demos and histories" `Slow (fun () -> check_native_scenario ~expect:[ "ok"; "Conflict"; "CapacityError" ] "capacity" scenario_capacity);
          Alcotest.test_case "capacity of files" `Slow (fun () -> check_native_scenario ~expect:[ "ok"; "CapacityError" ] "files" scenario_files);
          Alcotest.test_case "capacity of bytes" `Slow (fun () -> check_native_scenario ~expect:[ "ok"; "CapacityError" ] "size" scenario_size);
          Alcotest.test_case "native processes race for one winner" `Slow check_race ] );
      ( "malformed storage",
        List.map
          (fun (label, steps) ->
            Alcotest.test_case label `Slow (fun () ->
                check_native_scenario
                  ~expect:(if List.mem label [ "valid scenes file"; "valid catalog"; "scenes: created as an integer"; "scenes: duplicate key"; "scenes: format true"; "scenes: format 1.0"; "scenes: single revision at 7" ] then [ "ok" ] else [ "StorageError" ])
                  label steps;
                Array.iter (fun d -> restore_perms (Filename.concat scratch d)) (Sys.readdir scratch)))
          storage_scenarios );
      ("types", [ Alcotest.test_case "typed invariants" `Quick check_types; Alcotest.test_case "session guard" `Quick check_guard;
                         Alcotest.test_case "float spellings" `Quick check_float_spellings;
                         Alcotest.test_case "bodies: BOM, Intlit" `Quick check_bodies;
                         Alcotest.test_case "revision and size boundaries" `Quick check_boundaries ]) ]
