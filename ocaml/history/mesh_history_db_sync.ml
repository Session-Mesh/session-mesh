(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_history_state
module Py = Mesh_history_py
module R = Mesh_history_readers
module I = Mesh_history_index
open Py

module type TRANSPORT = sig
  type t
  type failure = Timeout | Read_timeout | Eof | Io of string | Bad_reply

  val start : unit -> [ `No_helper | `Cannot_start of string | `Started of t ]
  val alive : t -> bool

  val exchange :
    t ->
    timeout:float ->
    read:bool ->
    Yojson.Safe.t ->
    (Yojson.Safe.t, failure) result

  val stop : t -> unit
  val shutdown : t -> unit
end

type config = {
  view : I.view;
  mono : unit -> float;
  now : unit -> float;
  log : string -> unit;
  oc_texts :
    kind:oc_kind ->
    sid:string ->
    after:int ->
    upto:int ->
    (string * string) list option;
}

let db_timeout = 30.
let db_read_timeout = 5.
let db_retry = 30.
let db_refused_retry = 300.
let db_batch = 400
let db_piece = 4000
let db_state_seq = 1_000_000_000

(* ---- text pieces *)

let pieces text =
  let s = strip text in
  let n = String.length s in
  let out = ref [] in
  let skip_space from =
    let rec go i =
      if i >= n then n
      else
        let d = String.get_utf_8_uchar s i in
        if is_space (Uchar.to_int (Uchar.utf_decode_uchar d)) then
          go (i + Uchar.utf_decode_length d)
        else i
    in
    go from
  in
  (* the byte offsets of the first db_piece + 1 code points of the rest: only
     what the next piece needs is scanned, so the work is linear in the text *)
  let offs = Array.make (db_piece + 2) 0 in
  let pos = ref 0 in
  let continue = ref true in
  while !continue do
    let cps = ref 0 and i = ref !pos in
    while !i < n && !cps <= db_piece do
      offs.(!cps) <- !i;
      incr cps;
      i := !i + Uchar.utf_decode_length (String.get_utf_8_uchar s !i)
    done;
    if !cps > db_piece then (
      let cut = ref (-1) in
      let j = ref (db_piece - 1) in
      while !cut < 0 && !j >= db_piece / 2 do
        let c = s.[offs.(!j)] in
        if offs.(!j + 1) - offs.(!j) = 1 && (c = ' ' || c = '\n') then cut := !j;
        decr j
      done;
      let cut = if !cut > 0 then !cut else db_piece in
      out := String.sub s !pos (offs.(cut) - !pos) :: !out;
      pos := skip_space offs.(cut))
    else (
      if !pos < n then out := String.sub s !pos (n - !pos) :: !out;
      continue := false)
  done;
  List.rev !out

let searchable q =
  (* re.findall(r"\w+", q) *)
  let is_word_cp = Mesh_history_word.is_word in
  let terms = ref [] and cur = ref 0 in
  let n = String.length q in
  let i = ref 0 in
  while !i < n do
    let d = String.get_utf_8_uchar q !i in
    let cp = Uchar.to_int (Uchar.utf_decode_uchar d) in
    if is_word_cp cp then incr cur
    else if !cur > 0 then (
      terms := !cur :: !terms;
      cur := 0);
    i := !i + Uchar.utf_decode_length d
  done;
  if !cur > 0 then terms := !cur :: !terms;
  match !terms with
  | [] -> false
  | last :: _ -> List.for_all (fun t -> t >= 2) !terms && last >= 3

(* ---- what is extracted from a line *)

let claude_chunks d =
  match get d "type" with
  | `String "user" ->
      let tx = R.text (get (get_or d "message" (`Assoc [])) "content") in
      let skip =
        truthy (get d "isSidechain")
        || truthy (get d "isCompactSummary")
        || truthy (get d "isMeta")
        || get d "toolUseResult" <> `Null
      in
      if
        skip || tx = ""
        || List.exists (fun prefix -> has_prefix ~prefix tx) R.auto_prefixes
      then []
      else [ ("user", tx) ]
  | `String "assistant" when not (truthy (get d "isSidechain")) ->
      let tx = R.text (get (get d "message" ||| `Assoc []) "content") in
      if tx <> "" then [ ("assistant", tx) ] else []
  | _ -> []

let codex_chunks d =
  let p = get d "payload" ||| `Assoc [] in
  if get d "type" <> `String "event_msg" then []
  else
    match get p "message" with
    | `String msg -> (
        let role =
          match get p "type" with
          | `String "user_message" -> Some "user"
          | `String "agent_message" -> Some "assistant"
          | _ -> None
        in
        match role with Some r when strip msg <> "" -> [ (r, msg) ] | _ -> [])
    | _ -> []

let pi_chunks d =
  let m = get d "message" ||| `Assoc [] in
  let tx =
    if get d "type" = `String "message" then R.text (get m "content") else ""
  in
  if tx <> "" then
    match get m "role" with
    | `String (("user" | "assistant") as r) -> [ (r, tx) ]
    | _ -> []
  else []

let gemini_chunks d =
  match get d "type" with
  | `String (("user" | "gemini") as k) when not (has_key d "$set") ->
      let tx = R.parts (get d "content") in
      if tx <> "" then [ ((if k = "user" then "user" else "assistant"), tx) ]
      else []
  | _ -> []

let copilot_chunks d =
  let tx = get (get d "data" ||| `Assoc []) "content" in
  let role =
    match get d "type" with
    | `String "user.message" -> Some "user"
    | `String "assistant.message" -> Some "assistant"
    | _ -> None
  in
  match (role, tx) with
  | Some r, `String t when strip t <> "" -> [ (r, t) ]
  | _ -> []

let agy_chunks d =
  let tx = get d "content" in
  let role =
    match get d "type" with
    | `String "USER_INPUT" -> Some "user"
    | `String "PLANNER_RESPONSE" -> Some "assistant"
    | _ -> None
  in
  match (role, tx) with
  | Some r, `String t when strip t <> "" -> [ (r, t) ]
  | _ -> []

let chunks_of_line (agent : Agent.t) d =
  match agent with
  | Claude -> claude_chunks d
  | Codex -> codex_chunks d
  | Pi -> pi_chunks d
  | Gemini -> gemini_chunks d
  | Copilot -> copilot_chunks d
  | Agy -> agy_chunks d
  | Vibe | Opencode -> []

(* ---- quarantine *)

let purge_quarantined base =
  let dir = Filename.dirname base
  and prefix = Filename.basename base ^ ".corrupt-" in
  let names = try Array.to_list (Sys.readdir dir) with Sys_error _ -> [] in
  let stamp_of n =
    let l = String.length prefix in
    String.sub n l (min 15 (String.length n - l))
  in
  let found = List.filter (fun n -> has_prefix ~prefix n) names in
  let stamps = List.sort_uniq compare (List.map stamp_of found) in
  let newest = match List.rev stamps with s :: _ -> Some s | [] -> None in
  List.iter
    (fun n ->
      if Some (stamp_of n) <> newest then
        try Unix.unlink (Filename.concat dir n) with Unix.Unix_error _ -> ())
    found

type aux =
  | Line_epoch of int
  | Oc_aux of int * int
  | Vibe_aux of string list * bool

let state_keys_cleared = ()

module Make (T : TRANSPORT) = struct
  type synced = Synced | Failed | Refused

  type t = {
    cfg : config;
    mutable proc : T.t option;
    mutable retry_at : float;
    mutable ready : bool;
    mutable live : bool;
    gens : (string, int) Hashtbl.t;
    cursors : (string, int * int) Hashtbl.t;
    known : (string, Agent.t * string) Hashtbl.t;
    aux : (string, aux) Hashtbl.t;
    refused : (string * int, unit) Hashtbl.t;
    owner : (Agent.t * string, string) Hashtbl.t;
    mutable resync : bool;
  }

  let create cfg =
    {
      cfg;
      proc = None;
      retry_at = 0.;
      ready = false;
      live = false;
      gens = Hashtbl.create 64;
      cursors = Hashtbl.create 64;
      known = Hashtbl.create 64;
      aux = Hashtbl.create 64;
      refused = Hashtbl.create 8;
      owner = Hashtbl.create 64;
      resync = false;
    }

  let ready t = t.ready
  let live t = t.live
  let key_view (a, i) = (a, Some i)

  let clear_state t =
    Hashtbl.reset t.gens;
    Hashtbl.reset t.cursors;
    Hashtbl.reset t.known;
    Hashtbl.reset t.aux;
    Hashtbl.reset t.owner;
    Hashtbl.reset t.refused

  let fail t reason ?(quarantine = false) ?(retry = db_retry) () =
    (match t.proc with Some p -> ( try T.stop p with _ -> ()) | None -> ());
    t.proc <- None;
    t.ready <- false;
    t.live <- false;
    t.retry_at <- t.cfg.mono () +. retry;
    clear_state t;
    t.cfg.log ("history: database helper stopped: " ^ reason);
    if quarantine then (
      let base = Filename.concat t.cfg.view.v_cache_dir "history.sqlite" in
      let tm = Unix.gmtime (t.cfg.now ()) in
      let stamp =
        Printf.sprintf "%04d%02d%02d-%02d%02d%02d" (tm.Unix.tm_year + 1900)
          (tm.Unix.tm_mon + 1) tm.Unix.tm_mday tm.Unix.tm_hour tm.Unix.tm_min
          tm.Unix.tm_sec
      in
      List.iter
        (fun suffix ->
          try
            Unix.rename (base ^ suffix)
              (Printf.sprintf "%s.corrupt-%s%s" base stamp suffix)
          with Unix.Unix_error _ -> ())
        [ ""; "-wal"; "-shm" ];
      purge_quarantined base)

  let err_code reply =
    match reply with
    | `Assoc l -> (
        match List.assoc_opt "error" l with
        | Some (`Assoc e) -> (
            match List.assoc_opt "code" e with
            | Some (`String c) ->
                Some
                  ( c,
                    match List.assoc_opt "message" e with
                    | Some (`String m) -> m
                    | _ -> "" )
            | _ -> None)
        | _ -> None)
    | _ -> None

  let exchange_safe t proc request timeout ~read =
    match T.exchange proc ~timeout ~read request with
    | Error T.Read_timeout -> None
    | Error f ->
        fail t
          (match f with
          | T.Timeout -> "timeout"
          | T.Eof -> "helper exited"
          | T.Io m -> m
          | T.Bad_reply -> "bad reply"
          | T.Read_timeout -> "")
          ();
        None
    | Ok reply -> (
        match err_code reply with
        | Some ((("corrupt" | "busy" | "db") as c), m) ->
            fail t (c ^ ": " ^ m) ~quarantine:(c = "corrupt") ();
            None
        | _ -> Some reply)

  let jget reply k =
    match reply with
    | `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l)
    | _ -> `Null

  let ok reply = jget reply "ok" = `Bool true

  let spawn t timeout =
    match T.start () with
    | `No_helper ->
        t.retry_at <- t.cfg.mono () +. 300.;
        None
    | `Cannot_start m ->
        fail t ("cannot start: " ^ m) ();
        None
    | `Started proc -> (
        t.proc <- Some proc;
        match
          exchange_safe t proc
            (`Assoc [ ("op", `String "cursors") ])
            timeout ~read:false
        with
        | None -> None
        | Some reply when not (ok reply) ->
            fail t
              ("the helper cannot open the database: "
              ^ Yojson.Safe.to_string (jget reply "error"))
              ~retry:db_refused_retry ();
            None
        | Some reply ->
            (match jget reply "cursors" with
            | `List rows ->
                List.iter
                  (fun row ->
                    match
                      (jget row "agent", jget row "id", jget row "path")
                    with
                    | `String a, `String id, `String path -> (
                        match Agent.of_string a with
                        | None -> ()
                        | Some agent ->
                            Hashtbl.replace t.known path (agent, id);
                            Hashtbl.replace t.owner (agent, id) path;
                            let int k =
                              match jget row k with `Int i -> i | _ -> 0
                            in
                            Hashtbl.replace t.cursors path
                              (int "offset", int "next_seq");
                            Hashtbl.replace t.gens path (int "gen");
                            if agent <> Vibe && agent <> Opencode then
                              Hashtbl.replace t.aux path
                                (Line_epoch (int "epoch")))
                    | _ -> ())
                  rows
            | _ -> ());
            Some proc)

  let call t ?(read = false) request =
    if t.cfg.mono () < t.retry_at then None
    else
      let timeout = if read then db_read_timeout else db_timeout in
      let proc =
        match t.proc with
        | Some p when T.alive p -> Some p
        | _ -> spawn t timeout
      in
      match proc with
      | None -> None
      | Some p -> exchange_safe t p request timeout ~read

  let close t =
    let proc = t.proc in
    t.proc <- None;
    t.ready <- false;
    t.live <- false;
    t.retry_at <- 0.;
    clear_state t;
    Option.iter (fun p -> try T.shutdown p with _ -> ()) proc

  (* ---- records and chunks *)

  let eligible (s : state) =
    s.id <> None && (not s.sub)
    && (s.n_user <> 0 || s.summary <> "" || (s.agent = Vibe && s.title <> ""))

  let opt_f = function None -> `Null | Some f -> `Float f

  let record path (s : state) gen_ =
    let meta =
      match state_to_json s with
      | `Assoc l ->
          `Assoc
            (List.filter_map
               (fun k -> Option.map (fun v -> (k, v)) (List.assoc_opt k l))
               [
                 "branch";
                 "version";
                 "name";
                 "recap";
                 "first";
                 "last_user";
                 "last_assistant";
                 "n_user";
                 "n_assistant";
                 "models";
                 "tin";
                 "tout";
                 "tcr";
                 "tcw";
                 "web";
                 "bytes";
                 "source";
               ]
            @ if s.bytes = None then [ ("bytes", `Null) ] else [])
      | j -> j
    in
    [
      ("op", `String "ingest");
      ("agent", `String (Agent.to_string s.agent));
      ("id", match s.id with Some i -> `String i | None -> `Null);
      ("path", `String path);
      ("cwd", `String s.cwd);
      ("title", `String s.title);
      ("started", opt_f s.started);
      ("updated", opt_f s.updated);
      ("tokens", `Int (s.tin + s.tout));
      ("summary", `String s.summary);
      ("gen", `Int gen_);
      ("meta", meta);
    ]

  let state_chunks (s : state) =
    List.mapi
      (fun i tx ->
        `Assoc
          [
            ("seq", `Int (db_state_seq + i));
            ("role", `String "state");
            ("text", `String (cp_prefix tx db_piece));
          ])
      [ s.name; s.recap ]

  let chunk seq role text : Yojson.Safe.t =
    `Assoc [ ("seq", `Int seq); ("role", `String role); ("text", `String text) ]

  (* the complete lines of [start, end) of a transcript, [db_batch] chunks at a time *)
  let iter_batches path agent start end_ seq0 f =
    let batch = ref []
    and n_batch = ref 0
    and seq = ref seq0
    and pos = ref start in
    let stop = ref false in
    (try
       ignore
         (Mesh_safe_file.with_regular path (fun fd _ ->
              let splitter =
                Mesh_jsonl_lines.create ~max_line_bytes:R.line_limits.max_bytes
                  ()
              in
              let buf = Bytes.create (1 lsl 20) in
              let rd = ref start in
              let on_line = function
                | Mesh_jsonl_lines.Too_long -> ()
                | Line l when not !stop ->
                    (match Mesh_jsonl_value.decode R.line_limits l with
                    | Error _ -> ()
                    | Ok d -> (
                        match chunks_of_line agent d with
                        | exception Bad_line -> ()
                        | found ->
                            List.iter
                              (fun (role, text) ->
                                List.iter
                                  (fun piece ->
                                    batch := chunk !seq role piece :: !batch;
                                    incr n_batch;
                                    incr seq)
                                  (pieces text))
                              found));
                    pos := start + Mesh_jsonl_lines.consumed splitter;
                    if !n_batch >= db_batch then (
                      if not (f (List.rev !batch) !pos !seq false) then
                        stop := true;
                      batch := [];
                      n_batch := 0)
                | Line _ -> ()
              in
              let rec loop () =
                if (not !stop) && !rd < end_ then
                  let want = min (Bytes.length buf) (end_ - !rd) in
                  let n =
                    Mesh_safe_file.read_at fd ~offset:!rd buf ~pos:0 ~len:want
                  in
                  if n > 0 then (
                    rd := !rd + n;
                    Mesh_jsonl_lines.feed splitter buf ~pos:0 ~len:n on_line;
                    loop ())
              in
              loop ();
              pos := start + Mesh_jsonl_lines.consumed splitter))
     with _ -> ());
    if not !stop then ignore (f (List.rev !batch) !pos !seq true)

  let text_batches texts seq0 f =
    let batch = ref [] and n = ref 0 and seq = ref seq0 and stop = ref false in
    List.iter
      (fun (role, text) ->
        List.iter
          (fun piece ->
            if not !stop then (
              batch := chunk !seq role piece :: !batch;
              incr n;
              incr seq;
              if !n >= db_batch then (
                if not (f (List.rev !batch) !seq false) then stop := true;
                batch := [];
                n := 0)))
          (pieces text))
      texts;
    if not !stop then ignore (f (List.rev !batch) !seq true)

  let drop_state t path =
    Hashtbl.remove t.gens path;
    Hashtbl.remove t.cursors path;
    Hashtbl.remove t.known path;
    Hashtbl.remove t.aux path

  let unsynced t path =
    Hashtbl.remove t.gens path;
    Hashtbl.remove t.cursors path;
    Hashtbl.remove t.aux path

  let published t path = t.cfg.view.v_entry path <> None

  let eligible_holders t (key : Agent.t * string) =
    List.filter
      (fun p ->
        match t.cfg.view.v_entry p with Some e -> eligible e.s | None -> false)
      (t.cfg.view.v_holders (key_view key))

  let forget_path t path gen_ ~force =
    match Hashtbl.find_opt t.known path with
    | None -> true
    | Some ((agent, id) as key) ->
        let proceed =
          if force || eligible_holders t key = [] then (
            match
              call t
                (`Assoc
                   [
                     ("op", `String "forget");
                     ("agent", `String (Agent.to_string agent));
                     ("id", `String id);
                     ("gen", `Int gen_);
                   ])
            with
            | None -> false
            | Some _ ->
                Hashtbl.remove t.owner key;
                true)
          else true
        in
        if proceed then drop_state t path;
        proceed

  let gen_of_batch t path g last =
    if last then g
    else
      let before = Option.value ~default:0 (Hashtbl.find_opt t.gens path) in
      if before < g then before else g - 1

  let send t path (s : state) g chunks (offset, next_seq, epoch) ~replace ~last
      =
    let req =
      record path s (gen_of_batch t path g last)
      @ [
          ("chunks", `List (chunks @ state_chunks s));
          ("replace_chunks", `Bool replace);
          ( "cursor",
            `Assoc
              [
                ("offset", `Int offset);
                ("next_seq", `Int next_seq);
                ("epoch", `Int epoch);
              ] );
        ]
    in
    match call t (`Assoc req) with
    | None -> Failed
    | Some reply when ok reply -> Synced
    | Some reply ->
        if not (Hashtbl.mem t.refused (path, g)) then (
          Hashtbl.replace t.refused (path, g) ();
          t.cfg.log
            ("history: database refused " ^ path ^ ": "
            ^ Yojson.Safe.to_string (jget reply "error")));
        Refused

  let progress t path (s : state) offset seq aux =
    match s.id with
    | None -> ()
    | Some id ->
        Hashtbl.replace t.known path (s.agent, id);
        Hashtbl.replace t.owner (s.agent, id) path;
        Hashtbl.replace t.cursors path (offset, seq);
        Hashtbl.replace t.aux path aux

  let sync_lines t path (e : entry) g =
    let s = e.s in
    let offset, seq =
      Option.value ~default:(0, 0) (Hashtbl.find_opt t.cursors path)
    in
    let epoch = Epoch.to_int e.epoch in
    let replace =
      e.offset < offset
      || (not (Hashtbl.mem t.cursors path))
      || Hashtbl.find_opt t.aux path <> Some (Line_epoch epoch)
    in
    let offset, seq = if replace then (0, 0) else (offset, seq) in
    let result = ref Synced in
    let first = ref replace in
    let aborted = ref false in
    iter_batches path s.agent offset e.offset seq (fun chunks off sq last ->
        if t.cfg.view.v_stopped () && not last then (
          result := Failed;
          aborted := true;
          false)
        else
          match
            send t path s g chunks (off, sq, epoch) ~replace:!first ~last
          with
          | Synced ->
              first := false;
              progress t path s off sq (Line_epoch epoch);
              true
          | (Failed | Refused) as r ->
              if r = Refused then unsynced t path;
              result := r;
              aborted := true;
              false);
    if !aborted then !result
    else (
      Hashtbl.replace t.gens path g;
      Synced)

  type plan = {
    replace : bool;
    texts : (string * string) list;
    offset : int;
    aux : aux option;
  }

  let oc_plan t path (e : entry) aux =
    match e.inc with
    | Oc inc -> (
        let stored =
          match aux with
          | Some (Oc_aux (ep, cur)) -> ep = inc.oc_epoch && cur <= inc.cur
          | _ -> false
        in
        let sid = String.sub path 9 (String.length path - 9) in
        match
          t.cfg.oc_texts ~kind:inc.kind ~sid
            ~after:
              (if stored then
                 match aux with Some (Oc_aux (_, c)) -> c | _ -> 0
               else 0)
            ~upto:inc.cur
        with
        | None -> None
        | Some texts ->
            Some
              {
                replace = not stored;
                texts;
                offset = inc.cur;
                aux = Some (Oc_aux (inc.oc_epoch, inc.cur));
              })
    | Hashes _ -> None

  let vibe_plan path (e : entry) aux =
    let session_dir = Filename.dirname path in
    let hashes = match e.inc with Hashes h -> h | Oc _ -> [] in
    let replace =
      match aux with
      | Some (Vibe_aux (h, _)) ->
          not (List.for_all (fun x -> List.mem x hashes) h)
      | _ -> true
    in
    let stored =
      ref
        (if replace then []
         else match aux with Some (Vibe_aux (h, _)) -> h | _ -> [])
    in
    let texts = ref [] in
    List.iter
      (fun digest ->
        let chunk =
          if List.mem digest !stored then None
          else R.vibe_chunk ~session_dir digest
        in
        match chunk with
        | Some c ->
            stored := !stored @ [ digest ];
            texts := !texts @ c
        | None -> ())
      hashes;
    if replace && hashes <> [] && !stored = [] then None
    else
      Some
        {
          replace;
          texts = !texts;
          offset = List.length !stored;
          aux =
            Some (Vibe_aux (!stored, List.length !stored < List.length hashes));
        }

  let sync_whole t path (e : entry) g =
    let s = e.s in
    let known = Hashtbl.mem t.known path in
    let cursor =
      Option.value ~default:(0, 0) (Hashtbl.find_opt t.cursors path)
    in
    let aux = if known then Hashtbl.find_opt t.aux path else None in
    let plan =
      if s.agent = Opencode then oc_plan t path e aux else vibe_plan path e aux
    in
    if plan = None && known then Refused
    else
      let plan =
        match plan with
        | Some p -> p
        | None ->
            { replace = false; texts = []; offset = fst cursor; aux = None }
      in
      let before, seq0 = if plan.replace then (0, 0) else cursor in
      let seq_final = ref seq0
      and result = ref Synced
      and aborted = ref false
      and first = ref plan.replace in
      text_batches plan.texts seq0 (fun chunks seq last ->
          seq_final := seq;
          if t.cfg.view.v_stopped () && not last then (
            result := Failed;
            aborted := true;
            false)
          else
            match
              send t path s g chunks
                ((if last then plan.offset else before), seq, 0)
                ~replace:!first ~last
            with
            | Synced ->
                first := false;
                true
            | (Failed | Refused) as r ->
                if r = Refused then unsynced t path;
                result := r;
                aborted := true;
                false);
      if !aborted then !result
      else (
        (match s.id with
        | Some id ->
            Hashtbl.replace t.known path (s.agent, id);
            Hashtbl.replace t.owner (s.agent, id) path
        | None -> ());
        Hashtbl.replace t.cursors path (plan.offset, !seq_final);
        Hashtbl.remove t.aux path;
        (match plan.aux with
        | Some a -> (
            Hashtbl.replace t.aux path a;
            match a with
            | Vibe_aux (_, true) -> Hashtbl.remove t.gens path
            | _ -> Hashtbl.replace t.gens path g)
        | None -> ());
        Synced)

  let db_started t ~wait:_ =
    (match t.proc with Some p -> T.alive p | None -> false)
    || call t (`Assoc [ ("op", `String "stats") ]) <> None

  let canonical t path (s : state) =
    match s.id with
    | None -> true
    | Some id -> (
        match eligible_holders t (s.agent, id) with
        | [] -> true
        | first :: _ -> first = path)

  let sync_one t path (e : entry) =
    let s = e.s and g = e.g in
    let key = Option.map (fun i -> (s.agent, i)) s.id in
    let owner_is_path =
      match key with
      | Some k -> Hashtbl.find_opt t.owner k = Some path
      | None -> false
    in
    if Hashtbl.find_opt t.gens path = Some g && owner_is_path then Synced
    else if Hashtbl.mem t.refused (path, g) then Refused
    else if t.cfg.mono () < t.retry_at then Failed
    else if not (db_started t ~wait:None) then Failed
    else if not (canonical t path s) then (
      drop_state t path;
      Synced)
    else if not (eligible s) then (
      (match key with
      | Some k when Hashtbl.mem t.owner k -> Hashtbl.replace t.known path k
      | _ -> ());
      if forget_path t path g ~force:true then Synced else Failed)
    else (
      (match key with
      | Some k -> (
          match Hashtbl.find_opt t.owner k with
          | Some o when o <> path -> drop_state t path
          | _ -> ())
      | None -> ());
      if s.agent = Vibe || s.agent = Opencode then sync_whole t path e g
      else sync_lines t path e g)

  let sync_one_safe t path (e : entry) =
    try sync_one t path e with
    | Out_of_memory -> raise Out_of_memory
    | _ ->
        if not (Hashtbl.mem t.refused (path, e.g)) then (
          Hashtbl.replace t.refused (path, e.g) ();
          t.cfg.log ("history: database sync of " ^ path ^ " failed"));
        unsynced t path;
        Refused

  let unmirrored t ~wait =
    if wait <> None then t.ready <- false;
    false

  let reconcile t ~wait =
    let live = t.cfg.view.v_paths () in
    let g = t.cfg.view.v_gen () in
    if not (db_started t ~wait) then unmirrored t ~wait
    else
      let stale =
        Hashtbl.fold
          (fun p _ acc -> if List.mem p live then acc else p :: acc)
          t.known []
        |> List.sort compare
      in
      let rec go = function
        | [] -> true
        | p :: rest ->
            if published t p then go rest
            else if not (forget_path t p g ~force:false) then unmirrored t ~wait
            else (
              if published t p then t.resync <- true;
              go rest)
      in
      go stale

  let refused_count t =
    Hashtbl.fold
      (fun (p, g) () n ->
        match t.cfg.view.v_entry p with Some e when e.g = g -> n + 1 | _ -> n)
      t.refused 0

  let sync_all t =
    let mark = t.cfg.view.v_gen () in
    let items =
      List.filter_map
        (fun p -> Option.map (fun e -> (p, e)) (t.cfg.view.v_entry p))
        (List.sort compare (t.cfg.view.v_paths ()))
    in
    let rec go complete = function
      | [] -> Some (mark, complete)
      | (p, e) :: rest ->
          if t.cfg.view.v_stopped () then None
          else
            let r = sync_one_safe t p e in
            if r = Failed || t.cfg.view.v_stopped () then None
            else go (complete && r <> Refused) rest
    in
    go true items

  let finish t =
    let rec attempt n =
      if n = 0 then None
      else
        match sync_all t with
        | None -> None
        | Some synced ->
            if not (reconcile t ~wait:None) then None
            else if not t.resync then Some synced
            else (
              t.resync <- false;
              attempt (n - 1))
    in
    match attempt 3 with
    | None -> ()
    | Some (mark, complete) ->
        if (not complete) && refused_count t > 0 then
          t.cfg.log
            (Printf.sprintf
               "history: %d conversation(s) refused by the database: it is not \
                read until they are accepted"
               (refused_count t));
        if t.cfg.view.v_gen () = mark && complete then (
          t.ready <- true;
          t.live <- true)

  let stats t =
    `Assoc
      [
        ("ready", `Bool t.ready);
        ("live", `Bool t.live);
        ("synced", `Int (Hashtbl.length t.gens));
        ("refused", `Int (refused_count t));
        ("skipped", `Int (t.cfg.view.v_skipped ()));
      ]

  let listing t ~since =
    if not t.ready then None
    else
      match
        call t ~read:true
          (`Assoc
             [
               ("op", `String "list");
               ("since", match since with Some s -> `Int s | None -> `Null);
               ("current", `Int (t.cfg.view.v_gen ()));
             ])
      with
      | Some reply when ok reply && t.ready -> (
          match
            (jget reply "sessions", jget reply "gone", jget reply "full")
          with
          | `List s, `List g, `Bool f -> Some (s, g, f)
          | _ -> None)
      | _ -> None

  let detail t agent sid =
    if not t.ready then None
    else
      match
        call t ~read:true
          (`Assoc
             [
               ("op", `String "detail");
               ("agent", `String (Agent.to_string agent));
               ("id", `String sid);
             ])
      with
      | Some reply when ok reply && jget reply "found" = `Bool true ->
          Some (jget reply "session")
      | _ -> None

  let search t q limit =
    if (not t.live) || not (searchable q) then None
    else
      match
        call t ~read:true
          (`Assoc
             [
               ("op", `String "search");
               ("q", `String q);
               ("mode", `String "text");
               ("limit", `Int limit);
             ])
      with
      | Some reply when ok reply -> (
          match jget reply "results" with
          | `List hits ->
              Some
                (List.filter_map
                   (fun h ->
                     match (jget h "agent", jget h "id") with
                     | `String a, `String i -> (
                         match Agent.of_string a with
                         | Some ag when t.cfg.view.v_is_key (ag, i) ->
                             Some (a ^ ":" ^ i)
                         | _ -> None)
                     | _ -> None)
                   hits)
          | _ -> None)
      | _ -> None

  let mirror t : I.mirror =
    {
      I.sync_one = (fun p e -> ignore (sync_one_safe t p e));
      finish = (fun () -> finish t);
      reconcile = (fun ~wait -> reconcile t ~wait);
      close = (fun () -> close t);
      unready = (fun () -> t.ready <- false);
      listing = (fun ~since -> listing t ~since);
      detail = (fun a s -> detail t a s);
      search = (fun q l -> search t q l);
      stats = (fun () -> stats t);
    }
end
