(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_history_state
module Py = Mesh_history_py

type sql =
  | Null
  | Int of int
  | Float of float
  | Text of string
  | Blob of string

exception Sql_error

type raw_message = {
  rowid : int;
  id : string;
  typ : string option;
  data : string;
  parts : unit -> string list;
}

type table = Session_v2 | Session_v1

module type STORE = sig
  type t

  val open_ : unit -> t option
  val file_exists : unit -> bool
  val close : t -> unit
  val session_rows : t -> table -> sql list list option
  val has_session_messages : t -> sid:string -> bool
  val has_table : t -> kind:oc_kind -> bool
  val row_id : t -> kind:oc_kind -> sid:string -> rowid:int -> string option
  val count_upto : t -> kind:oc_kind -> sid:string -> rowid:int -> int

  val messages :
    t ->
    kind:oc_kind ->
    sid:string ->
    after:int ->
    upto:int option ->
    raw_message list

  val search : t -> string -> cancelled:(unit -> bool) -> string list
end

type row = {
  sid : string;
  cwd : string;
  title : string;
  version : string;
  created : float option;
  updated : float option;
  key : Stamp.t;
}

type message = {
  m_rowid : int;
  m_id : string;
  role : string option;
  texts : string list;
  usage : int * int * int * int;
  model : string option;
}

let settle_seconds = 20.

let base0 =
  {
    b_n_user = 0;
    b_n_assistant = 0;
    b_tin = 0;
    b_tout = 0;
    b_tcr = 0;
    b_tcw = 0;
    b_models = [];
    b_first = "";
    b_last_user = "";
    b_last_assistant = "";
  }

let id_ok s =
  let n = String.length s in
  n >= 12 && n <= 64
  && String.sub s 0 4 = "ses_"
  &&
  let ok = ref true in
  String.iteri
    (fun i c ->
      if
        i >= 4
        && not
             ((c >= '0' && c <= '9')
             || (c >= 'A' && c <= 'Z')
             || (c >= 'a' && c <= 'z'))
      then ok := false)
    s;
  !ok

(* repr(bytes): the change key of a value the store holds as a BLOB *)
let bytes_repr b =
  let quote =
    if String.contains b '\'' && not (String.contains b '"') then '"' else '\''
  in
  let buf = Buffer.create (String.length b + 3) in
  Buffer.add_char buf 'b';
  Buffer.add_char buf quote;
  String.iter
    (fun c ->
      if c = quote || c = '\\' then (
        Buffer.add_char buf '\\';
        Buffer.add_char buf c)
      else if c = '\t' then Buffer.add_string buf "\\t"
      else if c = '\n' then Buffer.add_string buf "\\n"
      else if c = '\r' then Buffer.add_string buf "\\r"
      else if c < ' ' || c >= '\127' then
        Buffer.add_string buf (Printf.sprintf "\\x%02x" (Char.code c))
      else Buffer.add_char buf c)
    b;
  Buffer.add_char buf quote;
  Buffer.contents buf

let typed_row (r : sql list) =
  match r with
  | [ sid; cwd; title; version; created; updated ] -> (
      match sid with
      | Text sid when id_ok sid ->
          let text = function Text s -> s | _ -> "" in
          let num = function
            | Int i when abs i < 100_000_000_000_000_000 ->
                Some (float_of_int i)
            | Float f when Float.is_finite f && Float.abs f < 1e17 -> Some f
            | _ -> None
          in
          let key =
            match updated with
            | Int i when abs i < 100_000_000_000_000_000 ->
                Stamp.Num (float_of_int i)
            | Float f when Float.is_finite f && Float.abs f < 1e17 ->
                Stamp.Num f
            | Null -> Stamp.Repr "None"
            | Text s -> Stamp.Repr ("'" ^ s ^ "'")
            | Int i -> Stamp.Repr (string_of_int i)
            | Float f -> Stamp.Repr (Printf.sprintf "%.17g" f)
            | Blob b -> Stamp.Repr (bytes_repr b)
          in
          Some
            {
              sid;
              cwd = text cwd;
              title = text title;
              version = text version;
              created = num created;
              updated = num updated;
              key;
            }
      | _ -> None)
  | _ -> None

let placeholder title =
  Py.has_prefix ~prefix:"New session - " title
  || Py.has_prefix ~prefix:"Child session - " title

let fold acc rows =
  let acc = ref acc in
  let strs texts = List.filter (fun t -> Py.strip t <> "") texts in
  List.iter
    (fun (role, texts, (a, b, c, d), model) ->
      let texts = strs texts in
      match role with
      | Some "user" ->
          let first =
            match texts with
            | t :: _ when !acc.b_first = "" -> Py.clip t 240
            | _ -> !acc.b_first
          in
          let last_user =
            match List.rev texts with
            | t :: _ -> Py.clip t 400
            | [] -> !acc.b_last_user
          in
          acc :=
            {
              !acc with
              b_n_user = !acc.b_n_user + 1;
              b_first = first;
              b_last_user = last_user;
            }
      | Some "assistant" ->
          let last =
            match List.rev texts with
            | t :: _ -> Py.clip t 400
            | [] -> !acc.b_last_assistant
          in
          let models =
            match model with
            | Some m when m <> "" && not (List.mem m !acc.b_models) ->
                !acc.b_models @ [ m ]
            | _ -> !acc.b_models
          in
          acc :=
            {
              !acc with
              b_n_assistant = !acc.b_n_assistant + 1;
              b_last_assistant = last;
              b_tin = !acc.b_tin + a;
              b_tout = !acc.b_tout + b;
              b_tcr = !acc.b_tcr + c;
              b_tcw = !acc.b_tcw + d;
              b_models = models;
            }
      | _ -> ())
    rows;
  !acc

let oc_json raw : Yojson.Safe.t =
  match Mesh_jsonl_value.decode Mesh_history_readers.line_limits raw with
  | Ok (`Assoc _ as j) -> j
  | _ -> `Assoc []

module Make (S : STORE) = struct
  let kind_of con table sid =
    if table = Session_v2 && S.has_session_messages con ~sid then V2 else V1

  let content con kind (m : raw_message) =
    let data = oc_json m.data in
    match kind with
    | V2 ->
        let typ = m.typ in
        let items =
          if typ = Some "assistant" then Py.get data "content"
          else `List [ data ]
        in
        let texts =
          match items with
          | `List l ->
              List.filter_map
                (fun (c : Yojson.Safe.t) ->
                  match c with
                  | `Assoc _
                    when Py.get_or c "type" (`String "text") = `String "text"
                    -> (
                      match Py.get c "text" with
                      | `String t -> Some t
                      | _ -> None)
                  | _ -> None)
                l
          | _ -> []
        in
        ignore con;
        (typ, texts, (0, 0, 0, 0), None)
    | V1 ->
        let parts = List.map oc_json (m.parts ()) in
        let tokens =
          match Py.get data "tokens" with `Assoc _ as t -> t | _ -> `Assoc []
        in
        let cache =
          match Py.get tokens "cache" with `Assoc _ as c -> c | _ -> `Assoc []
        in
        let usage =
          ( Py.int_or_zero (Py.get tokens "input"),
            Py.int_or_zero (Py.get tokens "output")
            + Py.int_or_zero (Py.get tokens "reasoning"),
            Py.int_or_zero (Py.get cache "read"),
            Py.int_or_zero (Py.get cache "write") )
        in
        let model =
          match Py.get data "modelID" with
          | `String m when m <> "" -> Some m
          | _ -> (
              match Py.get data "model" with
              | `Assoc _ as nested -> (
                  match Py.get nested "modelID" with
                  | `String m -> Some m
                  | _ -> None)
              | _ -> None)
        in
        let role =
          match Py.get data "role" with `String r -> Some r | _ -> None
        in
        let texts =
          List.filter_map
            (fun p ->
              if Py.get p "type" = `String "text" then
                match Py.get p "text" with `String t -> Some t | _ -> None
              else None)
            parts
        in
        (role, texts, usage, model)

  let messages con ~kind ~sid ~after ~upto =
    if not (S.has_table con ~kind) then []
    else
      List.map
        (fun (m : raw_message) ->
          let role, texts, usage, model = content con kind m in
          { m_rowid = m.rowid; m_id = m.id; role; texts; usage; model })
        (S.messages con ~kind ~sid ~after ~upto)

  let valid con kind sid (inc : oc_cursor option) =
    match inc with
    | None -> false
    | Some c when c.kind <> kind -> false
    | Some c when c.cur = 0 -> true
    | Some c -> (
        S.has_table con ~kind
        &&
        match S.row_id con ~kind ~sid ~rowid:c.cur with
        | Some id ->
            id = c.cid && S.count_upto con ~kind ~sid ~rowid:c.cur = c.n
        | None -> false)

  let fold_messages base ms =
    fold base (List.map (fun m -> (m.role, m.texts, m.usage, m.model)) ms)

  let advance con kind sid inc idle =
    let inc =
      if valid con kind sid inc then Option.get inc
      else
        {
          kind;
          cur = 0;
          cid = "";
          n = 0;
          base = base0;
          oc_epoch = (match inc with Some c -> c.oc_epoch + 1 | None -> 0);
          is_open = false;
        }
    in
    let rows = messages con ~kind ~sid ~after:inc.cur ~upto:None in
    let n_rows = List.length rows in
    let settled =
      if idle then rows
      else if n_rows = 0 then []
      else List.filteri (fun i _ -> i < n_rows - 1) rows
    in
    let unsettled = List.filteri (fun i _ -> i >= List.length settled) rows in
    let base = fold_messages inc.base settled in
    let inc =
      match List.rev settled with
      | last :: _ ->
          {
            inc with
            cur = last.m_rowid;
            cid = last.m_id;
            n = inc.n + List.length settled;
            base;
          }
      | [] -> inc
    in
    ( { inc with is_open = List.length settled < n_rows },
      fold_messages base unsettled )

  let state con table (r : row) inc ~now =
    let s = new_state Opencode in
    s.id <- Some r.sid;
    s.cwd <- r.cwd;
    s.version <- r.version;
    s.started <-
      Option.bind r.created (fun c ->
          if c <> 0. then Some (c /. 1000.) else None);
    s.updated <-
      Option.bind r.updated (fun u ->
          if u <> 0. then Some (u /. 1000.) else None);
    s.title <- (if placeholder r.title then "" else Py.clip r.title 160);
    let idle =
      now -. (Option.value ~default:0. r.updated /. 1000.) > settle_seconds
    in
    let inc, view = advance con (kind_of con table r.sid) r.sid inc idle in
    s.n_user <- view.b_n_user;
    s.n_assistant <- view.b_n_assistant;
    s.tin <- view.b_tin;
    s.tout <- view.b_tout;
    s.tcr <- view.b_tcr;
    s.tcw <- view.b_tcw;
    s.models <- view.b_models;
    s.first <- view.b_first;
    s.last_user <- view.b_last_user;
    s.last_assistant <- view.b_last_assistant;
    (s, inc)

  let rows con =
    let found = ref [] in
    List.iter
      (fun table ->
        match S.session_rows con table with
        | None -> ()
        | Some rs ->
            List.iter
              (fun r ->
                match typed_row r with
                | Some row ->
                    if not (List.mem_assoc row.sid !found) then
                      found := !found @ [ (row.sid, (table, row)) ]
                | None -> ())
              rs)
      [ Session_v2; Session_v1 ];
    !found

  let sync ~now ~known ~broken ~seen ~put ~rand =
    let con = S.open_ () in
    let close () = Option.iter S.close con in
    Fun.protect ~finally:close @@ fun () ->
    let keep_known () =
      List.iter (fun (k, _) -> Hashtbl.replace seen k ()) known
    in
    let rs =
      match con with
      | Some c -> ( try Some (rows c) with Sql_error -> None)
      | None -> if S.file_exists () then None else Some []
    in
    match rs with
    | None ->
        keep_known ();
        false
    | Some rs ->
        let changed = ref false in
        (try
           List.iter
             (fun (sid, (table, (r : row))) ->
               let key = "opencode:" ^ sid in
               Hashtbl.replace seen key ();
               let old = List.assoc_opt key known in
               let skip =
                 (match old with
                   | Some o -> (
                       Stamp.equal o.stamp r.key
                       &&
                       match o.inc with
                       | Oc c -> not c.is_open
                       | Hashes _ -> false)
                   | None -> false)
                 ||
                 match Hashtbl.find_opt broken key with
                 | Some b -> Stamp.equal b r.key
                 | None -> false
               in
               if not skip then
                 match
                   try
                     Ok
                       (state (Option.get con) table r
                          (match old with
                          | Some { inc = Oc c; _ } -> Some c
                          | _ -> None)
                          ~now)
                   with
                   | Sql_error -> raise Sql_error
                   | (Stack_overflow | Out_of_memory) as e -> raise e
                   | _ -> Error ()
                 with
                 | Error () -> Hashtbl.replace broken key r.key
                 | Ok (s, inc) ->
                     Hashtbl.remove broken key;
                     let same =
                       match old with
                       | Some o ->
                           Stamp.equal o.stamp r.key && o.s = s
                           && o.inc = Oc inc
                       | None -> false
                     in
                     if not same then (
                       put key
                         {
                           stamp = r.key;
                           size = 0;
                           offset = 0;
                           s;
                           inc = Oc inc;
                           epoch = Epoch.fresh rand;
                           ino = None;
                           fp = None;
                           g = 0;
                         };
                       changed := true))
             rs
         with Sql_error -> keep_known ());
        !changed

  let search q ~cancelled ~known =
    if cancelled () || q = "" then []
    else
      match S.open_ () with
      | None -> []
      | Some con ->
          Fun.protect
            ~finally:(fun () -> S.close con)
            (fun () ->
              if cancelled () then []
              else
                let ids = List.sort_uniq compare (S.search con q ~cancelled) in
                List.filter_map
                  (fun i ->
                    let k = "opencode:" ^ i in
                    if known k then Some k else None)
                  ids)
end
