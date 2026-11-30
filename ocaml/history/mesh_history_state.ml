(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Agent = struct
  type t = Claude | Codex | Pi | Opencode | Gemini | Agy | Copilot | Vibe

  let all = [ Claude; Codex; Pi; Opencode; Gemini; Agy; Copilot; Vibe ]

  let to_string = function
    | Claude -> "claude"
    | Codex -> "codex"
    | Pi -> "pi"
    | Opencode -> "opencode"
    | Gemini -> "gemini"
    | Agy -> "agy"
    | Copilot -> "copilot"
    | Vibe -> "vibe"

  let of_string s = List.find_opt (fun a -> to_string a = s) all

  let deletable = function
    | Claude | Codex | Pi | Gemini -> true
    | Opencode | Agy | Copilot | Vibe -> false

  let fingerprinted = function
    | Agy -> true
    | Claude | Codex | Pi | Opencode | Gemini | Copilot | Vibe -> false
end

module Epoch = struct
  type t = int

  let min = 1 lsl 61
  let fresh bits = min lor (bits () land ((1 lsl 60) - 1))
  let of_int i = if i >= min then Some i else None
  let to_int t = t
end

module Stamp = struct
  type t = Ns of int | Num of float | Repr of string

  let equal a b =
    match (a, b) with
    | Ns x, Ns y -> x = y
    | Num x, Num y -> x = y
    | Ns x, Num y | Num y, Ns x -> float_of_int x = y
    | Repr x, Repr y -> x = y
    | Repr _, (Ns _ | Num _) | (Ns _ | Num _), Repr _ -> false

  let to_json = function
    | Ns i -> `Int i
    | Num f -> `Float f
    | Repr s -> `String s

  let of_json = function
    | `Int i -> Some (Ns i)
    | `Float f -> Some (Num f)
    | `String s -> Some (Repr s)
    | _ -> None
end

type oc_base = {
  b_n_user : int;
  b_n_assistant : int;
  b_tin : int;
  b_tout : int;
  b_tcr : int;
  b_tcw : int;
  b_models : string list;
  b_first : string;
  b_last_user : string;
  b_last_assistant : string;
}

type oc_kind = V1 | V2

type oc_cursor = {
  kind : oc_kind;
  cur : int;
  cid : string;
  n : int;
  base : oc_base;
  oc_epoch : int;
  is_open : bool;
}

type inc = Hashes of string list | Oc of oc_cursor

type state = {
  agent : Agent.t;
  mutable id : string option;
  mutable cwd : string;
  mutable branch : string;
  mutable version : string;
  mutable title : string;
  mutable name : string;
  mutable recap : string;
  mutable summary : string;
  mutable first : string;
  mutable last_user : string;
  mutable last_assistant : string;
  mutable started : float option;
  mutable updated : float option;
  mutable n_user : int;
  mutable n_assistant : int;
  mutable models : string list;
  mutable tin : int;
  mutable tout : int;
  mutable tcr : int;
  mutable tcw : int;
  mutable web : int;
  mutable sub : bool;
  mutable source : string;
  mutable ids : (Yojson.Safe.t * Yojson.Safe.t list) list;
  mutable codex_messages : (string * string * string) list option;
  mutable bytes : int option;
}

let cache_version = 5
let summary_max = 20000

let new_state agent =
  {
    agent;
    id = None;
    cwd = "";
    branch = "";
    version = "";
    title = "";
    name = "";
    recap = "";
    summary = "";
    first = "";
    last_user = "";
    last_assistant = "";
    started = None;
    updated = None;
    n_user = 0;
    n_assistant = 0;
    models = [];
    tin = 0;
    tout = 0;
    tcr = 0;
    tcw = 0;
    web = 0;
    sub = false;
    source = "";
    ids = [];
    codex_messages = None;
    bytes = None;
  }

let copy_state s = { s with id = s.id }

type entry = {
  stamp : Stamp.t;
  size : int;
  offset : int;
  s : state;
  inc : inc;
  epoch : Epoch.t;
  ino : int option;
  fp : string option;
  g : int;
}

(* ---- JSON *)

let opt_float = function None -> `Null | Some f -> `Float f
let strs l = `List (List.map (fun s -> `String s) l)

let state_to_json s : Yojson.Safe.t =
  let base =
    [
      ("agent", `String (Agent.to_string s.agent));
      ("id", match s.id with None -> `Null | Some i -> `String i);
      ("cwd", `String s.cwd);
      ("branch", `String s.branch);
      ("version", `String s.version);
      ("title", `String s.title);
      ("name", `String s.name);
      ("recap", `String s.recap);
      ("summary", `String s.summary);
      ("first", `String s.first);
      ("last_user", `String s.last_user);
      ("last_assistant", `String s.last_assistant);
      ("started", opt_float s.started);
      ("updated", opt_float s.updated);
      ("n_user", `Int s.n_user);
      ("n_assistant", `Int s.n_assistant);
      ("models", strs s.models);
      ("tin", `Int s.tin);
      ("tout", `Int s.tout);
      ("tcr", `Int s.tcr);
      ("tcw", `Int s.tcw);
      ("web", `Int s.web);
      ("sub", `Bool s.sub);
      ("source", `String s.source);
      ("_ids", `List (List.map (fun (m, use) -> `List [ m; `List use ]) s.ids));
    ]
  in
  let codex =
    match s.codex_messages with
    | None -> []
    | Some l ->
        [
          ( "_codex_messages",
            `List
              (List.map
                 (fun (a, b, c) -> `List [ `String a; `String b; `String c ])
                 l) );
        ]
  in
  let bytes =
    match s.bytes with None -> [] | Some b -> [ ("bytes", `Int b) ]
  in
  `Assoc (base @ codex @ bytes)

let ( let* ) = Option.bind
let field j k = match j with `Assoc l -> List.assoc_opt k l | _ -> None

let str_field j k =
  match field j k with Some (`String s) -> Some s | _ -> None

let int_field j k = match field j k with Some (`Int i) -> Some i | _ -> None

(* A total the Python reader stored after adding a float (3.0) is read back as
   the integer it equals. *)
let total_field j k =
  match field j k with
  | Some (`Int i) -> Some i
  | Some (`Float f) when Float.is_integer f && Float.abs f < 9007199254740992.
    ->
      Some (int_of_float f)
  | _ -> None

let float_opt = function
  | `Null -> Some None
  | `Float f -> Some (Some f)
  | `Int i -> Some (Some (float_of_int i))
  | _ -> None

let state_of_json j =
  let* agent = Option.bind (str_field j "agent") Agent.of_string in
  let* id =
    match field j "id" with
    | Some `Null -> Some None
    | Some (`String s) -> Some (Some s)
    | _ -> None
  in
  let s_ k = Option.value ~default:"" (str_field j k) in
  let i_ k = Option.value ~default:0 (total_field j k) in
  let* started = float_opt (Option.value ~default:`Null (field j "started")) in
  let* updated = float_opt (Option.value ~default:`Null (field j "updated")) in
  let models =
    match field j "models" with
    | Some (`List l) ->
        List.filter_map (function `String s -> Some s | _ -> None) l
    | _ -> []
  in
  let ids =
    match field j "_ids" with
    | Some (`List l) ->
        List.filter_map
          (function `List [ m; `List use ] -> Some (m, use) | _ -> None)
          l
    | _ -> []
  in
  let codex_messages =
    match field j "_codex_messages" with
    | Some (`List l) ->
        Some
          (List.filter_map
             (function
               | `List [ `String a; `String b; `String c ] -> Some (a, b, c)
               | _ -> None)
             l)
    | _ -> None
  in
  Some
    {
      agent;
      id;
      cwd = s_ "cwd";
      branch = s_ "branch";
      version = s_ "version";
      title = s_ "title";
      name = s_ "name";
      recap = s_ "recap";
      summary = s_ "summary";
      first = s_ "first";
      last_user = s_ "last_user";
      last_assistant = s_ "last_assistant";
      started;
      updated;
      n_user = i_ "n_user";
      n_assistant = i_ "n_assistant";
      models;
      tin = i_ "tin";
      tout = i_ "tout";
      tcr = i_ "tcr";
      tcw = i_ "tcw";
      web = i_ "web";
      sub = (match field j "sub" with Some (`Bool b) -> b | _ -> false);
      source = s_ "source";
      ids;
      codex_messages;
      bytes = int_field j "bytes";
    }

let base_to_json b : Yojson.Safe.t =
  `Assoc
    [
      ("n_user", `Int b.b_n_user);
      ("n_assistant", `Int b.b_n_assistant);
      ("tin", `Int b.b_tin);
      ("tout", `Int b.b_tout);
      ("tcr", `Int b.b_tcr);
      ("tcw", `Int b.b_tcw);
      ("models", strs b.b_models);
      ("first", `String b.b_first);
      ("last_user", `String b.b_last_user);
      ("last_assistant", `String b.b_last_assistant);
    ]

let base_of_json j =
  let i k = Option.value ~default:0 (int_field j k)
  and s k = Option.value ~default:"" (str_field j k) in
  {
    b_n_user = i "n_user";
    b_n_assistant = i "n_assistant";
    b_tin = i "tin";
    b_tout = i "tout";
    b_tcr = i "tcr";
    b_tcw = i "tcw";
    b_models =
      (match field j "models" with
      | Some (`List l) ->
          List.filter_map (function `String s -> Some s | _ -> None) l
      | _ -> []);
    b_first = s "first";
    b_last_user = s "last_user";
    b_last_assistant = s "last_assistant";
  }

let inc_to_json : inc -> Yojson.Safe.t = function
  | Hashes h -> `Assoc [ ("hashes", strs h) ]
  | Oc c ->
      `Assoc
        [
          ("kind", `String (match c.kind with V1 -> "v1" | V2 -> "v2"));
          ("cur", `Int c.cur);
          ("cid", `String c.cid);
          ("n", `Int c.n);
          ("base", base_to_json c.base);
          ("epoch", `Int c.oc_epoch);
          ("open", `Bool c.is_open);
        ]

let inc_of_json j =
  match field j "hashes" with
  | Some (`List l) ->
      Some
        (Hashes (List.filter_map (function `String s -> Some s | _ -> None) l))
  | _ ->
      let* kind =
        match str_field j "kind" with
        | Some "v1" -> Some V1
        | Some "v2" -> Some V2
        | _ -> None
      in
      let* cur = int_field j "cur" in
      let* n = int_field j "n" in
      let* base = field j "base" in
      Some
        (Oc
           {
             kind;
             cur;
             cid = Option.value ~default:"" (str_field j "cid");
             n;
             base = base_of_json base;
             oc_epoch = Option.value ~default:0 (int_field j "epoch");
             is_open =
               (match field j "open" with Some (`Bool b) -> b | _ -> false);
           })

let entry_to_json e : Yojson.Safe.t =
  let opt = function None -> [] | Some x -> [ x ] in
  `Assoc
    ([
       ("mtime", Stamp.to_json e.stamp);
       ("size", `Int e.size);
       ("offset", `Int e.offset);
       ("s", state_to_json e.s);
       ("inc", inc_to_json e.inc);
       ("epoch", `Int (Epoch.to_int e.epoch));
     ]
    @ opt (Option.map (fun i -> ("ino", `Int i)) e.ino)
    @ opt (Option.map (fun f -> ("fp", `String f)) e.fp)
    @ [ ("g", `Int e.g) ])

let entry_of_json ~fresh_epoch j =
  let* stamp = Option.bind (field j "mtime") Stamp.of_json in
  let* size = int_field j "size" in
  let* offset = int_field j "offset" in
  let* s = Option.bind (field j "s") state_of_json in
  let inc =
    match Option.bind (field j "inc") inc_of_json with
    | Some i -> i
    | None -> Hashes []
  in
  let epoch =
    match Option.bind (int_field j "epoch") Epoch.of_int with
    | Some e -> e
    | None -> fresh_epoch ()
  in
  Some
    {
      stamp;
      size;
      offset;
      s;
      inc;
      epoch;
      ino = int_field j "ino";
      fp = str_field j "fp";
      g = Option.value ~default:0 (int_field j "g");
    }
