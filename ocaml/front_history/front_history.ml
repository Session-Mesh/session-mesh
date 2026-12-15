(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module I = Mesh_history_index

module Sid = struct
  type t = string

  let of_string s =
    let n = String.length s in
    let head = function
      | '0' .. '9' | 'A' .. 'Z' | 'a' .. 'z' -> true
      | _ -> false
    in
    let rest c = head c || c = '_' || c = '-' in
    if n >= 8 && n <= 64 && head s.[0] && String.for_all rest s then Some s
    else None

  let to_string s = s
end

type agent = Mesh_history_state.Agent.t

type backends = {
  env : I.env;
  opencode : I.opencode;
  oc_texts :
    kind:Mesh_history_state.oc_kind ->
    sid:string ->
    after:int ->
    upto:int ->
    (string * string) list option;
  codex_titles : db:string -> ((string * string) list, unit) result;
  database : (module Mesh_history_db_sync.TRANSPORT) option;
}

let real_database ~(env : I.env) =
  let config =
    {
      History_db_local.database =
        History_db_local.database_of_cache_file env.cache_file;
      getenv = env.getenv;
    }
  in
  match History_db_process.command ~getenv:env.getenv with
  | Some command ->
      (* MESH_HISTORY_CMD: the helper it names, as history_db.py starts it *)
      let module T = History_db_process.Make (struct
        let command = command
        let config = config
      end) in
      (module T : Mesh_history_db_sync.TRANSPORT)
  | None ->
      let module T = History_db_local.Make (struct
        let config = config
      end) in
      (module T : Mesh_history_db_sync.TRANSPORT)

exception Shut_down

type scan = { finished : bool Atomic.t; done_ : unit Eio.Promise.t }

type running = {
  sw : Eio.Switch.t;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
}

type t = {
  index : I.t;
  lock : Mutex.t;
  log : string -> unit;
  degraded : bool Atomic.t;  (** [_hist_degraded["on"]] *)
  mutable running : running option;
  mutable stopped : bool;
  mutable current : scan option;  (** [_hist_scan] *)
  mutable search_kill : (unit -> unit) option;  (** [_search["proc"]] *)
  mutable store_cancel : bool Atomic.t option;  (** [_search["store_cancel"]] *)
  store_worker : Eio.Semaphore.t;  (** [HISTORY_STORE_SEARCH], one worker *)
}

let create (b : backends) =
  let lock = Mutex.create () in
  let guard = { I.locked = (fun f -> Mutex.protect lock f) } in
  let index =
    I.create ~opencode:b.opencode ~codex_titles:b.codex_titles ~guard b.env
  in
  (match b.database with
  | None -> ()
  | Some (module T) ->
      let module D = Mesh_history_db_sync.Make (T) in
      let d =
        D.create
          {
            Mesh_history_db_sync.view = I.view index;
            mono = b.env.mono;
            now = b.env.now;
            log = b.env.log;
            oc_texts = b.oc_texts;
          }
      in
      I.set_mirror index (D.mirror d));
  {
    index;
    lock;
    log = b.env.log;
    degraded = Atomic.make false;
    running = None;
    stopped = false;
    current = None;
    search_kill = None;
    store_cancel = None;
    store_worker = Eio.Semaphore.make 1;
  }

let running t =
  match t.running with
  | Some r when not t.stopped -> r
  | Some _ | None -> raise Shut_down

let locked t f = Mutex.protect t.lock f
let in_thread label f = Eio_unix.run_in_systhread ~label f

(* ---------------------------------------------------------------- the scan *)

(* [_guarded_refresh]: no failure reaches a request *)
let guarded_refresh t =
  match I.refresh t.index with
  | (_ : bool) -> Atomic.set t.degraded false
  | exception Out_of_memory -> raise Out_of_memory
  | exception e ->
      Atomic.set t.degraded true;
      t.log
        (Printf.sprintf "history: scan failed, serving the last index (%s)"
           (Printexc.exn_slot_name e))

let scan_done s = Atomic.get s.finished

(* [history_scan()]: no yield between the test and the store, so two fibres
   asking at once share one scan *)
let scan t =
  let r = running t in
  match t.current with
  | Some s when not (scan_done s) -> s
  | Some _ | None ->
      let done_, resolve = Eio.Promise.create () in
      let s = { finished = Atomic.make false; done_ } in
      t.current <- Some s;
      Eio.Fiber.fork ~sw:r.sw (fun () ->
          Fun.protect
            ~finally:(fun () ->
              Atomic.set s.finished true;
              Eio.Promise.resolve resolve ())
            (fun () -> in_thread "history-scan" (fun () -> guarded_refresh t)));
      s

let await_scan t s ~timeout =
  let r = running t in
  match
    Eio.Time.with_timeout r.clock timeout (fun () ->
        Eio.Promise.await s.done_;
        Ok ())
  with
  | Ok () -> `Done
  | Error `Timeout -> `Timed_out

let start ~sw ~clock t =
  (match t.running with Some _ -> invalid_arg "Front_history.start" | None -> ());
  t.running <-
    Some { sw; clock = (clock :> float Eio.Time.clock_ty Eio.Resource.t) };
  ignore (scan t : scan)

let shutdown t =
  if not t.stopped then begin
    t.stopped <- true;
    I.request_stop t.index;
    (match t.current with
    | Some s when not (scan_done s) -> Eio.Promise.await s.done_
    | Some _ | None -> ());
    Option.iter (fun kill -> kill ()) t.search_kill;
    Option.iter (fun c -> Atomic.set c true) t.store_cancel;
    in_thread "history-flush" (fun () -> locked t (fun () -> I.flush t.index))
  end

(* ---------------------------------------------------------------- requests *)

type status = { gen : int; degraded : bool; skipped : int }

type delete_error = I.delete_error =
  | Not_found
  | Unsupported
  | Busy
  | Io of string

type raised = Raised of string

type _ request =
  | Status : status request
  | Listing :
      int option
      -> (Yojson.Safe.t list * Yojson.Safe.t list * bool, raised) result request
  | Detail : agent * Sid.t -> Yojson.Safe.t option request
  | Delete : agent * Sid.t -> (unit, delete_error) result request
  | Db_search : string -> string list option request
  | Search_argv : string -> string list option request
  | Search_ids : string list -> string list request
  | Newest_for : {
      agent : agent;
      cwd : string;
      since : float;
      exclude : string list;
    }
      -> string option request
  | Set_account_roots : (agent * string) list -> bool request
  | Holders : agent * Sid.t -> string list request
  | Account_detail : agent * Sid.t * string -> (string * string) option request

let history_client agent =
  Option.get (Mesh_clients.named (Mesh_history_state.Agent.to_string agent))

let answer : type a. t -> a request -> a =
 fun t -> function
  | Status ->
      {
        gen = I.gen t.index;
        degraded = Atomic.get t.degraded || I.scan_degraded t.index;
        skipped = I.skipped_count t.index;
      }
  | Listing since -> (
      match I.listing t.index ~since with
      | r -> Ok r
      | exception Out_of_memory -> raise Out_of_memory
      | exception e -> Error (Raised (Printexc.exn_slot_name e)))
  | Detail (agent, sid) ->
      let module Client = (val history_client agent) in
      Client.History.detail t.index (Sid.to_string sid)
  | Delete (agent, sid) ->
      let module Client = (val history_client agent) in
      Client.History.delete t.index (Sid.to_string sid)
  | Db_search q -> I.db_search t.index q
  | Search_argv q -> I.search_argv t.index q
  | Search_ids paths -> I.search_ids t.index paths
  | Newest_for { agent; cwd; since; exclude } ->
      let module Client = (val history_client agent) in
      Client.History.newest t.index ~cwd ~since ~exclude
  | Set_account_roots roots -> I.set_account_roots t.index roots
  | Holders (agent, sid) ->
      let module Client = (val history_client agent) in
      Client.History.holders t.index (Sid.to_string sid)
  | Account_detail (agent, sid, root) ->
      let module Client = (val history_client agent) in
      Client.History.account_detail t.index (Sid.to_string sid) ~root

let call t req =
  if t.stopped then raise Shut_down;
  in_thread "history-read" (fun () -> locked t (fun () -> answer t req))

let call_here t req =
  if t.stopped then raise Shut_down;
  locked t (fun () -> answer t req)

(* ---------------------------------------------------------------- searches *)

let search_store t q =
  if t.stopped then raise Shut_down;
  let cancel = Atomic.make false in
  Option.iter (fun c -> Atomic.set c true) t.store_cancel;
  t.store_cancel <- Some cancel;
  Fun.protect
    ~finally:(fun () -> Atomic.set cancel true)
    (fun () ->
      Eio.Semaphore.acquire t.store_worker;
      Fun.protect
        ~finally:(fun () -> Eio.Semaphore.release t.store_worker)
        (fun () ->
          in_thread "history-store-search" (fun () ->
              I.search_opencode t.index q ~cancelled:(fun () ->
                  Atomic.get cancel))))

type literal_error = Timed_out | Replaced

let search_timeout = 60.

(* A sink that keeps nothing: the child's stderr ([asyncio.subprocess.DEVNULL]) *)
module Discard = struct
  type t = unit

  let single_write () bufs = Cstruct.lenv bufs
  let copy () ~src = Eio.Flow.Pi.simple_copy ~single_write () ~src
end

let discard =
  let handler = Eio.Flow.Pi.sink (module Discard) in
  Eio.Resource.T ((), handler)

let literal_search t ~mgr argv =
  let r = running t in
  Option.iter (fun kill -> kill ()) t.search_kill;
  Eio.Switch.run ~name:"history-search" @@ fun sw ->
  let out_r, out_w = Eio.Process.pipe ~sw mgr in
  let proc =
    Eio.Process.spawn ~sw mgr ~stdout:out_w ~stderr:discard argv
  in
  Eio.Flow.close out_w;
  let kill () = try Eio.Process.signal proc Sys.sigkill with _ -> () in
  let mine = Some kill in
  t.search_kill <- mine;
  let finish () = if t.search_kill == mine then t.search_kill <- None in
  let read () =
    let out = Eio.Buf_read.(parse_exn take_all) ~max_size:max_int out_r in
    let status = Eio.Process.await proc in
    (out, status)
  in
  match Eio.Time.with_timeout r.clock search_timeout (fun () -> Ok (read ())) with
  | Error `Timeout ->
      finish ();
      (try Eio.Process.signal proc Sys.sigkill with _ -> ());
      ignore (Eio.Process.await proc : Eio.Process.exit_status);
      Error Timed_out
  | Ok (out, status) -> (
      finish ();
      match status with
      | `Signaled _ -> Error Replaced
      | `Exited _ -> Ok (I.parse_search_output out))
