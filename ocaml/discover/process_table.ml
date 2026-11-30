(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module IM = Map.Make (Int)

type stat = { comm : string; state : string; ppid : int; pgrp : int; sid : int; tty_nr : int; tpgid : int }

let present_unknown = { comm = "?"; state = "?"; ppid = -1; pgrp = -1; sid = -1; tty_nr = 0; tpgid = -1 }

type t = { procs : stat IM.t; complete : bool }

let of_list ?(complete = true) l =
  { procs = List.fold_left (fun m (pid, st) -> IM.add pid st m) IM.empty l; complete }

let find t pid = IM.find_opt pid t.procs
let pids t = List.map fst (IM.bindings t.procs)
let known_complete t = t.complete

(* Python's bytes.decode("utf-8", errors="replace") *)
let decode_replace s =
  let buf = Buffer.create (String.length s) in
  let d = Uutf.decoder ~encoding:`UTF_8 (`String s) in
  let rec go () =
    match Uutf.decode d with
    | `Uchar u ->
        Buffer.add_utf_8_uchar buf u;
        go ()
    | `Malformed _ ->
        Buffer.add_string buf "\xef\xbf\xbd";
        go ()
    | `End | `Await -> ()
  in
  go ();
  Buffer.contents buf

(* int(text) of Python for a field of /proc/<pid>/stat: an optional sign and
   digits, single underscores allowed between digits *)
let py_int s =
  let n = String.length s in
  let start = if n > 0 && (s.[0] = '-' || s.[0] = '+') then 1 else 0 in
  let digit i = i >= 0 && i < n && s.[i] >= '0' && s.[i] <= '9' in
  let ok = ref (n > start && digit start && digit (n - 1)) in
  for i = start to n - 1 do
    if not (digit i || (s.[i] = '_' && digit (i - 1) && digit (i + 1))) then ok := false
  done;
  if not !ok then None
  else
    let digits = String.concat "" (String.split_on_char '_' (String.sub s start (n - start))) in
    match int_of_string_opt ("0u" ^ digits) with
    | Some v -> Some (if s.[0] = '-' then -v else v)
    | None -> None

module Proc_stat = struct
  let decode = decode_replace

  (* Python's str.split() on the text after ") ": runs of whitespace *)
  let fields s =
    let ws c = c = ' ' || c = '\t' || c = '\n' || c = '\r' || c = '\x0b' || c = '\x0c' in
    let rec go i start acc =
      if i >= String.length s then List.rev (if start < i then String.sub s start (i - start) :: acc else acc)
      else if ws s.[i] then go (i + 1) (i + 1) (if start < i then String.sub s start (i - start) :: acc else acc)
      else go (i + 1) start acc
    in
    go 0 0 []

  let parse raw =
    let text = decode_replace raw in
    match (String.index_opt text '(', String.rindex_opt text ')') with
    | Some lp, Some rp when lp <= rp -> (
        let comm = String.sub text (lp + 1) (rp - lp - 1) in
        let after = if rp + 2 <= String.length text then String.sub text (rp + 2) (String.length text - rp - 2) else "" in
        match fields after with
        | state :: ppid :: pgrp :: sid :: tty :: tpgid :: _ -> (
            let n = py_int in
            match (n ppid, n pgrp, n sid, n tty, n tpgid) with
            | Some ppid, Some pgrp, Some sid, Some tty_nr, Some tpgid ->
                Ok { comm; state; ppid; pgrp; sid; tty_nr; tpgid }
            | _ -> Error `Malformed)
        | _ -> Error `Malformed)
    | _ -> Error `Malformed
end

module Host_rows = struct
  let unknown_name = "?"

  let is_int = function `Int _ -> true | _ -> false

  (* comm.encode("utf-8", "surrogateescape").decode("utf-8", "replace"): JSON text
     is valid UTF-8 here; a lone surrogate cannot be represented in OCaml *)
  let stat_of_row row =
    match row with
    | `Assoc _ -> (
        match (Jx.get "comm" row, Jx.get "state" row) with
        | `String comm, `String state ->
            let nums = List.map (fun k -> Jx.get k row) [ "pid"; "ppid"; "pgrp"; "sid"; "tpgid" ] in
            if List.for_all is_int nums then
              match nums with
              | [ _; `Int ppid; `Int pgrp; `Int sid; `Int tpgid ] ->
                  Some { comm = decode_replace comm; state; ppid; pgrp; sid; tty_nr = 0; tpgid }
              | _ -> None
            else None
        | _ -> None)
    | _ -> None

  let argv_of_row row =
    match Jx.get "argv" row with
    | `List l when List.for_all (function `String _ -> true | _ -> false) l ->
        Some (List.map (function `String s -> s | _ -> "") l)
    | _ -> None

  let tty_of_path p =
    let digits s = s <> "" && String.for_all (fun c -> c >= '0' && c <= '9') s in
    let after prefix =
      let n = String.length prefix in
      if String.length p > n && String.sub p 0 n = prefix then Some (String.sub p n (String.length p - n)) else None
    in
    match (after "/dev/pts/", after "/dev/ttys") with
    | Some d, _ when digits d -> Some p
    | _, Some d when digits d -> Some p
    | _ -> None

  type snapshot = { table : t; rows : (int * Y.t) list; answered : bool }

  let of_reply reply =
    let rows = match reply with Some r -> ( match Jx.get "processes" r with `List l -> Some l | _ -> None) | None -> None in
    let readable = List.filter (fun row -> stat_of_row row <> None) (Option.value rows ~default:[]) in
    let by_pid =
      List.fold_left
        (fun acc row ->
          match Jx.get "pid" row with
          | `Int pid -> if List.mem_assoc pid acc then List.map (fun (p, r) -> if p = pid then (p, row) else (p, r)) acc else acc @ [ (pid, row) ]
          | _ -> acc)
        [] readable
    in
    let answered = rows <> None in
    let complete =
      answered
      && (match reply with Some r -> Jx.get "complete" r = `Bool true | None -> false)
      && List.length by_pid = List.length (Option.value rows ~default:[])
    in
    let table =
      of_list ~complete (List.filter_map (fun (pid, row) -> Option.map (fun st -> (pid, st)) (stat_of_row row)) by_pid)
    in
    { table; rows = by_pid; answered }
end

module Facts = struct
  type t = { mutable facts : (int * (float * Y.t)) list }

  let create () = { facts = [] }
  let seconds = 5.0

  let remember t ~now table ~complete =
    let kept = if complete then [] else List.filter (fun (_, (seen, _)) -> now -. seen < seconds) t.facts in
    let kept = List.filter (fun (pid, _) -> not (List.mem_assoc pid table)) kept in
    t.facts <- kept @ List.map (fun (pid, row) -> (pid, (now, row))) table

  let fact t ~now pid key =
    match List.assoc_opt pid t.facts with
    | Some (seen, row) when now -. seen < seconds -> (
        match Jx.get key row with `Null -> None | v -> Some v)
    | _ -> None
end

module type SOURCE = sig
  val snapshot : unit -> t
  val read_stat : int -> stat option
  val cmdline : int -> string list
  val cwd : int -> string option
  val tty_of : int -> string option
  val proc_start : int -> float
end

module type HOST = sig
  val request_sync : Y.t -> timeout:float -> Y.t option
  val now : unit -> float
  val process_exists : int -> [ `Exists | `Gone | `Denied ]
  val darwin : bool
end

module Host_source (H : HOST) = struct
  let host_timeout = 1.0
  let facts = Facts.create ()

  let processes ?pids () =
    let req =
      match pids with
      | None -> `Assoc [ ("op", `String "processes") ]
      | Some l -> `Assoc [ ("op", `String "processes"); ("pids", `List (List.map (fun p -> `Int p) l)) ]
    in
    match H.request_sync req ~timeout:host_timeout with Some (`Assoc _ as r) -> Some r | _ -> None

  let snapshot () =
    let reply = processes () in
    let s = Host_rows.of_reply reply in
    if s.answered then Facts.remember facts ~now:(H.now ()) s.rows ~complete:(known_complete s.table);
    s.table

  let known_complete = known_complete

  let read_stat pid =
    if pid <= 0 || pid > 0x7FFFFFFF then None
    else
      match H.process_exists pid with
      | `Gone -> None
      | `Exists | `Denied -> (
          let reply = processes ~pids:[ pid ] () in
          let listed key = match reply with Some r -> ( match Jx.get key r with `List l -> l | _ -> []) | None -> [] in
          match
            List.find_map
              (fun row -> if Jx.get "pid" row = `Int pid then Host_rows.stat_of_row row else None)
              (listed "processes")
          with
          | Some st -> Some st
          | None ->
              if
                List.exists
                  (fun e -> Jx.get "pid" e = `Int pid && Jx.get "kind" e = `String "not_found")
                  (listed "errors")
              then None
              else Some present_unknown)

  let fact pid key = Facts.fact facts ~now:(H.now ()) pid key
  let cmdline pid = match fact pid "argv" with Some v -> Option.value (Host_rows.argv_of_row (`Assoc [ ("argv", v) ])) ~default:[] | None -> []
  let cwd pid = match fact pid "cwd" with Some (`String p) -> Some p | _ -> None
  let tty_of pid = match fact pid "stdin" with Some (`String p) -> Host_rows.tty_of_path p | _ -> None

  let proc_start pid =
    match fact pid "incarnation" with
    | Some (`String s) when H.darwin && s <> "" && String.length s <= 20 && String.for_all (fun c -> c >= '0' && c <= '9') s ->
        float_of_string s /. 1e6
    | _ -> 0.
end
