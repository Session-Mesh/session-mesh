(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pid = struct
  type t = int

  let of_int n = n
  let of_json = function `Int n -> Some n | _ -> None
  let to_int n = n
  let equal = Int.equal
end

module Agent_kind = struct
  type t =
    | Claude
    | Codex
    | Opencode
    | Pi
    | Copilot
    | Gemini
    | Agy
    | Vibe
    | Unknown of string

  let of_string = function
    | "claude" -> Claude
    | "codex" -> Codex
    | "opencode" -> Opencode
    | "pi" -> Pi
    | "copilot" -> Copilot
    | "gemini" -> Gemini
    | "agy" -> Agy
    | "vibe" -> Vibe
    | other -> Unknown other

  let to_string = function
    | Claude -> "claude"
    | Codex -> "codex"
    | Opencode -> "opencode"
    | Pi -> "pi"
    | Copilot -> "copilot"
    | Gemini -> "gemini"
    | Agy -> "agy"
    | Vibe -> "vibe"
    | Unknown other -> other

  let idle_observable = function
    | Claude | Codex | Opencode -> true
    | Pi | Copilot | Gemini | Agy | Vibe | Unknown _ -> false
end

type agent = {
  agent_pid : Pid.t;
  kind : Agent_kind.t;
  status : string option;
  updated : float option;
}

type target = { pid : Pid.t; agent : agent option }

let field name = function
  | `Assoc l -> List.assoc_opt name l
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _
  | `Tuple _ | `Variant _ ->
      None

let agent_of_json j =
  match (Option.bind (field "pid" j) Pid.of_json, field "type" j) with
  | Some agent_pid, Some (`String kind) ->
      Some
        {
          agent_pid;
          kind = Agent_kind.of_string kind;
          status =
            (match field "status" j with Some (`String s) -> Some s | _ -> None);
          updated =
            (match field "updated" j with
            | Some (`Int n) -> Some (float_of_int n)
            | Some (`Float f) -> Some f
            | _ -> None);
        }
  | _ -> None

let target_of_json j =
  match Option.bind (field "pid" j) Pid.of_json with
  | None -> None
  | Some pid -> Some { pid; agent = Option.bind (field "agent" j) agent_of_json }

let codex_quiet = 90.

let looks_idle ~now a =
  if not (Agent_kind.idle_observable a.kind) then false
  else
    match a.kind with
    | Agent_kind.Claude -> (
        match a.status with Some ("idle" | "waiting") -> true | _ -> false)
    | Agent_kind.Opencode when a.status <> Some "idle" -> false
    | Agent_kind.Codex | Agent_kind.Opencode | Agent_kind.Pi
    | Agent_kind.Copilot | Agent_kind.Gemini | Agent_kind.Agy | Agent_kind.Vibe
    | Agent_kind.Unknown _ -> (
        (* bool(updated) and time.time() - updated > CODEX_QUIET *)
        match a.updated with
        | Some u when u <> 0. -> now -. u > codex_quiet
        | Some _ | None -> false)

type resume_error = Transient of string | Lasting of string

let contains ~sub s =
  let n = String.length sub and m = String.length s in
  let rec go i = i + n <= m && (String.sub s i n = sub || go (i + 1)) in
  go 0

let resume_error_of ~status text =
  if status = 503 || contains ~sub:"already in progress" text then
    Transient text
  else Lasting text

type effects = {
  wall : unit -> float;
  sleep : float -> unit;
  sessions : unit -> (target list, string) result;
  resume_target : target -> (string, resume_error) result;
  pending_file : string;
  log : string -> unit;
}

type refusal = No_agent | Pi_not_reliable | Not_observable

let refusal_text = function
  | No_agent -> "No recognized agent in this session"
  | Pi_not_reliable ->
      "Pi does not report a reliable idle state; manual restart only"
  | Not_observable ->
      "This agent does not report a reliable idle state; manual restart only"

type poll = Cancelled | Dropped | Waiting | Resume | Failed of string

type _ request =
  | When_idle : target -> (unit, refusal) result request
  | Cancel : Pid.t -> unit request
  | Resumed_by_hand : Pid.t -> unit request
  | Pending_pids : Pid.t list request
  | Moved : (Pid.t * string) list request
  | Begin_restart : Pid.t -> bool request
  | End_restart : Pid.t -> unit request
  | Poll : Pid.t * target option -> poll request
  | Restarted : Pid.t * (string, resume_error) result -> unit request

exception Shut_down

let already_in_progress = "A restart is already in progress for this agent"

(* ---------------------------------------------------------------- the file *)

(* int(str): surrounding whitespace, a sign, digits with single underscores
   between them *)
let python_int text =
  let is_space c = c = ' ' || c = '\t' || c = '\n' || c = '\r' || c = '\011' || c = '\012' in
  let n = String.length text in
  let i = ref 0 and j = ref (n - 1) in
  while !i < n && is_space text.[!i] do incr i done;
  while !j >= !i && is_space text.[!j] do decr j done;
  let s = String.sub text !i (!j - !i + 1) in
  let neg, body =
    if s <> "" && (s.[0] = '-' || s.[0] = '+') then
      (s.[0] = '-', String.sub s 1 (String.length s - 1))
    else (false, s)
  in
  let ok = ref (body <> "") and prev_digit = ref false in
  String.iteri
    (fun k c ->
      match c with
      | '0' .. '9' -> prev_digit := true
      | '_' ->
          if not (!prev_digit && k + 1 < String.length body) then ok := false;
          prev_digit := false
      | _ -> ok := false)
    body;
  if (not !ok) || not !prev_digit then None
  else
    let digits = String.concat "" (String.split_on_char '_' body) in
    match int_of_string_opt digits with
    | Some v -> Some (if neg then -v else v)
    | None -> None

(* dict assignment and update: an existing key keeps its place *)
let rec assign key v = function
  | [] -> [ (key, v) ]
  | (k, _) :: rest when Pid.equal k key -> (k, v) :: rest
  | x :: rest -> x :: assign key v rest

let limits =
  {
    Mesh_jsonl_value.max_bytes = 64 lsl 20;
    max_depth = 128;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

let load_pending path =
  match In_channel.with_open_bin path In_channel.input_all with
  | exception Sys_error _ -> []
  | text -> (
      match Mesh_jsonl_value.decode limits text with
      | Ok (`Assoc l) -> (
          let rec go acc = function
            | [] -> Some acc
            | (k, v) :: rest -> (
                match python_int k with
                | Some pid -> go (assign (Pid.of_int pid) v acc) rest
                | None -> None)
          in
          match go [] l with Some entries -> entries | None -> [])
      | Ok _ | Error _ -> [])

let dump_pending entries =
  Py_json.dumps
    (`Assoc (List.map (fun (k, v) -> (string_of_int (Pid.to_int k), v)) entries))

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then begin
    mkdir_p (Filename.dirname dir);
    try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

let save_pending path entries =
  let text = dump_pending entries in
  let dir = Filename.dirname path in
  mkdir_p dir;
  let tmp, oc =
    Filename.open_temp_file ~perms:0o600 ~temp_dir:dir
      ("." ^ Filename.basename path ^ ".")
      ""
  in
  match
    Fun.protect
      ~finally:(fun () -> close_out_noerr oc)
      (fun () ->
        output_string oc text;
        flush oc;
        Unix.fsync (Unix.descr_of_out_channel oc));
    Unix.chmod tmp 0o600;
    Unix.rename tmp path
  with
  | () -> ()
  | exception exn ->
      (try Unix.unlink tmp with Unix.Unix_error _ -> ());
      raise exn

(* ---------------------------------------------------------------- the owner *)

type owned = {
  mutable pending : (Pid.t * Yojson.Safe.t) list;
  mutable done_ : (Pid.t * string) list;
  streak : (Pid.t, int) Hashtbl.t;
  restarting : (Pid.t, unit) Hashtbl.t;
}

type message =
  | Message : 'a request * ('a, exn) result Eio.Promise.u -> message

type t = {
  effects : effects;
  owned : owned;
  inbox : message Eio.Stream.t;
  mutable running : bool;
  mutable started : bool;
  stop : unit Eio.Promise.t * unit Eio.Promise.u;
}

let create effects =
  {
    effects;
    owned =
      {
        pending = [];
        done_ = [];
        streak = Hashtbl.create 8;
        restarting = Hashtbl.create 8;
      };
    inbox = Eio.Stream.create max_int;
    running = false;
    started = false;
    stop = Eio.Promise.create ();
  }

let pop o pid = o.pending <- List.filter (fun (k, _) -> not (Pid.equal k pid)) o.pending
let save t = save_pending t.effects.pending_file t.owned.pending

(* repr of the exception idle_watcher logs (approximate: not client-visible) *)
let describe = function
  | Unix.Unix_error (e, fn, arg) ->
      Printf.sprintf "OSError(%S, %S, %S)" (Unix.error_message e) fn arg
  | Sys_error s -> Printf.sprintf "OSError(%S)" s
  | exn -> Printexc.to_string exn

(* idle_watcher's except: one bad tab must not stop the watcher *)
let dropped_after_error t pid text =
  let o = t.owned in
  pop o pid;
  Hashtbl.remove o.streak pid;
  t.effects.log
    (Printf.sprintf "watcher: %d dropped after an error: %s" (Pid.to_int pid) text);
  try save t with Unix.Unix_error _ | Sys_error _ -> ()

(* agent["pid"] != wanted["agent_pid"] with Python's equality; raises (as
   wanted["agent_pid"] does) when the stored value is not an object holding
   the key *)
exception Unreadable of string

let same_agent_pid wanted pid =
  let n = Pid.to_int pid in
  match wanted with
  | `Assoc l -> (
      match List.assoc_opt "agent_pid" l with
      | None -> raise (Unreadable "KeyError('agent_pid')")
      | Some (`Int m) -> m = n
      | Some (`Float f) -> f = float_of_int n
      | Some (`Bool b) -> (if b then 1 else 0) = n
      | Some (`Intlit _ | `Null | `String _ | `List _ | `Assoc _ | `Tuple _ | `Variant _) ->
          false)
  | `List _ ->
      raise (Unreadable "TypeError('list indices must be integers or slices, not str')")
  | `String _ ->
      raise (Unreadable "TypeError('string indices must be integers, not 'str'')")
  | `Int _ | `Intlit _ -> raise (Unreadable "TypeError(\"'int' object is not subscriptable\")")
  | `Float _ -> raise (Unreadable "TypeError(\"'float' object is not subscriptable\")")
  | `Bool _ -> raise (Unreadable "TypeError(\"'bool' object is not subscriptable\")")
  | `Null | `Tuple _ | `Variant _ -> raise (Unreadable "TypeError('not subscriptable')")

let poll t pid row =
  let o = t.owned in
  match List.assoc_opt pid o.pending with
  | None | Some `Null -> Cancelled (* PENDING.get(pid) is None *)
  | Some wanted -> (
      let decide () =
        match row with
        | Some { agent = Some a; _ }
          when same_agent_pid wanted a.agent_pid
               && Agent_kind.idle_observable a.kind ->
            let s =
              if looks_idle ~now:(t.effects.wall ()) a then
                1 + Option.value ~default:0 (Hashtbl.find_opt o.streak pid)
              else 0
            in
            Hashtbl.replace o.streak pid s;
            if s < 2 then Waiting else Resume
        | Some { agent = Some _; _ } | Some { agent = None; _ } | None ->
            pop o pid;
            Hashtbl.remove o.streak pid;
            save t;
            Dropped
      in
      match decide () with
      | p -> p
      | exception Unreadable text ->
          dropped_after_error t pid text;
          Failed text
      | exception ((Unix.Unix_error _ | Sys_error _) as exn) ->
          dropped_after_error t pid (describe exn);
          Dropped)

let restarted t pid result =
  let o = t.owned in
  match result with
  | Ok name -> (
      o.done_ <- assign pid name o.done_;
      t.effects.log
        (Printf.sprintf "watcher: resumed %d -> %s" (Pid.to_int pid) name);
      pop o pid;
      Hashtbl.remove o.streak pid;
      try save t
      with (Unix.Unix_error _ | Sys_error _) as exn ->
        dropped_after_error t pid (describe exn))
  | Error e -> (
      let text, transient =
        match e with Transient s -> (s, true) | Lasting s -> (s, false)
      in
      t.effects.log
        (Printf.sprintf "watcher: resume %d failed: %s" (Pid.to_int pid) text);
      Hashtbl.remove o.streak pid;
      if not transient then
        try
          pop o pid;
          save t
        with (Unix.Unix_error _ | Sys_error _) as exn ->
          dropped_after_error t pid (describe exn))

let handle : type a. t -> a request -> a =
 fun t request ->
  let o = t.owned in
  match request with
  | When_idle target -> (
      match target.agent with
      | None -> Error No_agent
      | Some a -> (
          match a.kind with
          | Agent_kind.Pi -> Error Pi_not_reliable
          | Agent_kind.Claude | Agent_kind.Codex | Agent_kind.Opencode
          | Agent_kind.Copilot | Agent_kind.Gemini | Agent_kind.Agy
          | Agent_kind.Vibe | Agent_kind.Unknown _ ->
              if not (Agent_kind.idle_observable a.kind) then Error Not_observable
              else begin
                o.pending <-
                  assign target.pid
                    (`Assoc
                       [
                         ("since", `Float (t.effects.wall ()));
                         ("agent_pid", `Int (Pid.to_int a.agent_pid));
                       ])
                    o.pending;
                save t;
                Ok ()
              end))
  | Cancel pid ->
      pop o pid;
      save t
  | Resumed_by_hand pid ->
      if List.mem_assoc pid o.pending then begin
        pop o pid;
        save t
      end
  | Pending_pids -> List.map fst o.pending
  | Moved -> o.done_
  | Begin_restart pid ->
      if Hashtbl.mem o.restarting pid then false
      else (
        Hashtbl.replace o.restarting pid ();
        true)
  | End_restart pid -> Hashtbl.remove o.restarting pid
  | Poll (pid, row) -> poll t pid row
  | Restarted (pid, result) -> restarted t pid result

let owner t =
  let rec loop () =
    let (Message (request, reply)) = Eio.Stream.take t.inbox in
    let answer =
      match handle t request with
      | v -> Ok v
      | exception (Eio.Cancel.Cancelled _ as c) -> raise c
      | exception exn -> Error exn
    in
    Eio.Promise.resolve reply answer;
    loop ()
  in
  loop ()

let call t request =
  if not t.running then raise Shut_down;
  let promise, resolver = Eio.Promise.create () in
  Eio.Stream.add t.inbox (Message (request, resolver));
  match Eio.Promise.await promise with Ok v -> v | Error exn -> raise exn

let find_target rows pid = List.find_opt (fun (r : target) -> Pid.equal r.pid pid) rows

(* idle_watcher *)
let watch_loop t ~poll_every =
  let e = t.effects in
  let rec loop () =
    e.sleep poll_every;
    (if call t Pending_pids <> [] then
       match e.sessions () with
       | exception (Eio.Cancel.Cancelled _ as c) -> raise c
       | exception exn -> e.log ("watcher: " ^ Printexc.to_string exn)
       | Error text -> e.log ("watcher: " ^ text)
       | Ok rows ->
           List.iter
             (fun pid ->
               let row = find_target rows pid in
               match call t (Poll (pid, row)) with
               | Cancelled | Dropped | Waiting | Failed _ -> ()
               | Resume -> (
                   let target =
                     match row with Some r -> r | None -> { pid; agent = None }
                   in
                   match e.resume_target target with
                   | result -> call t (Restarted (pid, result))
                   | exception (Eio.Cancel.Cancelled _ as c) -> raise c
                   | exception exn ->
                       (* not an HTTPException: idle_watcher drops the pid *)
                       call t (Restarted (pid, Error (Lasting (Printexc.to_string exn))))))
             (call t Pending_pids));
    loop ()
  in
  loop ()

let start ~sw ?(poll_every = 5.) t =
  if t.started then invalid_arg "Idle_watch.start: started twice";
  t.started <- true;
  t.owned.pending <- load_pending t.effects.pending_file;
  t.running <- true;
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Fiber.first
        (fun () -> Eio.Promise.await (fst t.stop))
        (fun () ->
          Eio.Fiber.both (fun () -> owner t) (fun () -> watch_loop t ~poll_every));
      `Stop_daemon)

let shutdown t =
  if t.running then begin
    t.running <- false;
    ignore (Eio.Promise.try_resolve (snd t.stop) ())
  end
