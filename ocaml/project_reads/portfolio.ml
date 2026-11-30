(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Pyjson.json

let source = "ptyhost+proc"
let max_directories = 32
let max_output_bytes = 262_144
let observer_timeout = 3.
let max_observer_processes = 4
let observer_source = "gitwright-worktree-observe@4ded2e0d"
let diff_source = "gitwright-contextual-diff@04c1fcb"
let diff_selector_ttl = 60.
let max_diff_selectors = 256
let max_diff_files = 128
let max_diff_file_bytes = 4096
let max_contextual_diff_processes = 2

module Number = struct
  type t = json * float

  let of_json (v : json) =
    match v with
    | `Int i -> Some (v, float_of_int i)
    | `Intlit s -> ( match float_of_string_opt s with Some f when Float.is_finite f -> Some (v, f) | _ -> None)
    | `Float f when Float.is_finite f -> Some (v, f)
    | _ -> None

  let to_json (v, _) = v
  let to_float (_, f) = f
end

module Cwd = struct
  type t = string

  let of_json = function `String s when s <> "" -> Some s | _ -> None
end

module Selector = struct
  type t = string

  let of_untrusted s =
    if List.length (String.split_on_char '.' s) = 2 then Some s else None
end

type session = {
  id : string;
  name : string;
  created : Number.t;
  agent_status : string option;
  activity : Number.t option;
}

type directory = { cwd : Cwd.t; sessions : session list; diff_selector : Selector.t option }

type mesh_sessions =
  | Mesh_unavailable
  | Mesh_observed of { directories : directory list; unlocated : session list }

type worktree = { path : string; head : string option; branch : string option; detached : bool; bare : bool }
type observer_result = Observed of worktree list | Not_a_repository | Unavailable | Invalid_output

type worktrees =
  | Not_collected
  | Worktrees_unavailable of { observed_at : float }
  | Worktrees_observed of { observed_at : float; rows : (Cwd.t * observer_result) list }

type inventory = { observed_at : float; mesh_sessions : mesh_sessions; worktrees : worktrees }

let session_of_json (value : json) =
  match value with
  | `Assoc _ -> (
      match (Pyjson.get_or_null value "name", Option.bind (Pyjson.get value "created") Number.of_json) with
      | `String name, Some created when name <> "" ->
          Some
            {
              id = (match Pyjson.get_or_null value "id" with `String id -> id | _ -> name);
              name;
              created;
              agent_status =
                (match Pyjson.get_or_null value "agent" with
                | `Assoc _ as agent -> Pyjson.string_member agent "status"
                | _ -> None);
              activity = Option.bind (Pyjson.get value "activity") Number.of_json;
            }
      | _ -> None)
  | _ -> None

let by_name_created a b =
  match String.compare a.name b.name with
  | 0 ->
      Pyjson.compare_numbers (Number.to_json a.created) (Number.to_json b.created)
        ~approx:(Number.to_float a.created, Number.to_float b.created)
  | c -> c

let observed_inventory (mesh : json) ~listed ~observed_at =
  if not listed then { observed_at; mesh_sessions = Mesh_unavailable; worktrees = Not_collected }
  else begin
    let table = Hashtbl.create 16 and unlocated = ref [] in
    List.iter
      (fun raw ->
        match session_of_json raw with
        | None -> ()
        | Some session -> (
            match Pyjson.get_or_null raw "cwd" with
            | `String cwd when cwd <> "" ->
                Hashtbl.replace table cwd (session :: Option.value (Hashtbl.find_opt table cwd) ~default:[])
            | _ -> unlocated := session :: !unlocated))
      (match mesh with `List l -> l | _ -> []);
    let directories =
      Hashtbl.fold (fun cwd sessions acc -> (cwd, List.rev sessions) :: acc) table []
      |> List.sort (fun (a, _) (b, _) -> String.compare a b)
      |> List.map (fun (cwd, sessions) ->
             { cwd; sessions = List.stable_sort by_name_created sessions; diff_selector = None })
    in
    {
      observed_at;
      mesh_sessions = Mesh_observed { directories; unlocated = List.stable_sort by_name_created (List.rev !unlocated) };
      worktrees = Not_collected;
    }
  end

let rec take n = function x :: rest when n > 0 -> x :: take (n - 1) rest | _ -> []

let observed_cwds inventory =
  match inventory.mesh_sessions with
  | Mesh_unavailable -> []
  | Mesh_observed { directories; _ } -> List.map (fun d -> d.cwd) (take max_directories directories)

let str s : json = `String s

let session_to_json s : json =
  `Assoc
    ([
       ("id", str s.id);
       ("name", str s.name);
       ("created", Number.to_json s.created);
       ("agent", match s.agent_status with Some status -> `Assoc [ ("status", str status) ] | None -> `Null);
     ]
    @ match s.activity with Some a -> [ ("activity", Number.to_json a) ] | None -> [])

let state_string = function
  | Observed _ -> "observed"
  | Not_a_repository -> "not-a-repository"
  | Unavailable -> "unavailable"
  | Invalid_output -> "invalid-output"

let opt_string = function Some s -> str s | None -> `Null

let worktree_to_json w : json =
  `Assoc
    [
      ("path", str w.path);
      ("head", opt_string w.head);
      ("branch", opt_string w.branch);
      ("detached", `Bool w.detached);
      ("bare", `Bool w.bare);
    ]

let inventory_to_json i : json =
  let not_collected : json = `Assoc [ ("state", str "not-collected") ] in
  let worktrees : json =
    match i.worktrees with
    | Not_collected -> not_collected
    | Worktrees_unavailable { observed_at } ->
        `Assoc
          [
            ("state", str "unavailable");
            ("source", str observer_source);
            ("observed_at", `Float observed_at);
            ("directories", `List []);
          ]
    | Worktrees_observed { observed_at; rows } ->
        `Assoc
          [
            ("state", str "observed");
            ("source", str observer_source);
            ("observed_at", `Float observed_at);
            ( "directories",
              `List
                (List.map
                   (fun ((cwd : Cwd.t), result) ->
                     `Assoc
                       ([
                          ("cwd", str (cwd :> string));
                          ("state", str (state_string result));
                          ("source", str observer_source);
                          ("observed_at", `Float observed_at);
                        ]
                       @ match result with Observed w -> [ ("worktrees", `List (List.map worktree_to_json w)) ] | _ -> []))
                   rows) );
          ]
  in
  let mesh : json =
    match i.mesh_sessions with
    | Mesh_unavailable -> `Assoc [ ("state", str "unavailable") ]
    | Mesh_observed { directories; unlocated } ->
        `Assoc
          [
            ("state", str "observed");
            ( "directories",
              `List
                (List.map
                   (fun d ->
                     `Assoc
                       ([ ("cwd", str (d.cwd :> string)); ("sessions", `List (List.map session_to_json d.sessions)) ]
                       @
                       match d.diff_selector with
                       | Some s -> [ ("diff_selector", str (s :> string)) ]
                       | None -> []))
                   directories) );
            ("unlocated", `List (List.map session_to_json unlocated));
          ]
  in
  `Assoc
    [
      ("observed_at", `Float i.observed_at);
      ("source", str source);
      ("mesh_sessions", mesh);
      ("worktrees", worktrees);
      ("historical_state", not_collected);
    ]

(* ---- the observers' closed contracts *)

type observer = { installed : bool; run : executable:string -> Cwd.t -> observer_result }

let observer_path root = Filename.concat (Filename.concat (Filename.concat root "_opam") "bin") "gitwright-worktree-observe"
let contextual_diff_path root = Filename.concat (Filename.concat (Filename.concat root "_opam") "bin") "gitwright-contextual-diff"

let keys_are keys = function
  | `Assoc fields -> List.length fields = List.length keys && List.for_all (fun k -> List.mem_assoc k fields) keys
  | _ -> false

let worktree_of_json (v : json) =
  if not (keys_are [ "path"; "head"; "branch"; "detached"; "bare" ] v) then None
  else
    let field k = Pyjson.get_or_null v k in
    let opt = function `Null -> Some None | `String s -> Some (Some s) | _ -> None in
    match (field "path", opt (field "head"), opt (field "branch"), field "detached", field "bare") with
    | `String path, Some head, Some branch, `Bool detached, `Bool bare when path <> "" ->
        Some { path; head; branch; detached; bare }
    | _ -> None

let parse_observer_output raw =
  match Pyjson.decode ~max_bytes:max_output_bytes raw with
  | Error _ -> Invalid_output
  | Ok value -> (
      match Pyjson.get_or_null value "state" with
      | `String state -> (
          let only_state = keys_are [ "state" ] value in
          match state with
          | "not-a-repository" -> if only_state then Not_a_repository else Invalid_output
          | "unavailable" -> if only_state then Unavailable else Invalid_output
          | "invalid-output" -> Invalid_output
          | "observed" when keys_are [ "state"; "worktrees" ] value -> (
              match Pyjson.get_or_null value "worktrees" with
              | `List items ->
                  let parsed = List.map worktree_of_json items in
                  if List.for_all Option.is_some parsed then Observed (List.map Option.get parsed) else Invalid_output
              | _ -> Invalid_output)
          | _ -> Invalid_output)
      | _ -> Invalid_output
      | exception Pyjson.Shape -> Invalid_output)

type diff_result =
  | Diff_observed of { files : string list; unified : string }
  | Diff_not_a_repository
  | Diff_unavailable
  | Diff_invalid_output
  | Diff_clean
  | Diff_over_limit

let parse_contextual_diff_output raw =
  if Pyjson.contains_lone_surrogate raw then Diff_invalid_output
  else
    match Pyjson.decode ~max_bytes:max_output_bytes raw with
    | Error _ -> Diff_invalid_output
    | Ok value -> (
        try
          match Pyjson.get_or_null value "state" with
          | `String state -> (
              let only_state = keys_are [ "state" ] value in
              let plain r = if only_state then r else Diff_invalid_output in
              match state with
              | "not-a-repository" -> plain Diff_not_a_repository
              | "unavailable" -> plain Diff_unavailable
              | "invalid-output" -> Diff_invalid_output
              | "clean" -> plain Diff_clean
              | "over-limit" -> plain Diff_over_limit
              | "observed" when keys_are [ "state"; "files"; "unified" ] value -> (
                  match (Pyjson.get_or_null value "files", Pyjson.get_or_null value "unified") with
                  | `List files, `String unified
                    when List.length files <= max_diff_files
                         && List.for_all
                              (function
                                | `String p -> p <> "" && String.length p <= max_diff_file_bytes
                                | _ -> false)
                              files ->
                      Diff_observed { files = List.map (function `String p -> p | _ -> "") files; unified }
                  | _ -> Diff_invalid_output)
              | _ -> Diff_invalid_output)
          | _ -> Diff_invalid_output
        with Pyjson.Shape -> Diff_invalid_output)

let diff_result_to_json = function
  | Diff_observed { files; unified } ->
      `Assoc [ ("state", str "observed"); ("files", `List (List.map str files)); ("unified", str unified) ]
  | Diff_not_a_repository -> `Assoc [ ("state", str "not-a-repository") ]
  | Diff_unavailable -> `Assoc [ ("state", str "unavailable") ]
  | Diff_invalid_output -> `Assoc [ ("state", str "invalid-output") ]
  | Diff_clean -> `Assoc [ ("state", str "clean") ]
  | Diff_over_limit -> `Assoc [ ("state", str "over-limit") ]

(* ---- the process runner of both observers *)

type raw = Output of string | Gone

let is_executable path =
  match Unix.stat path with
  | { Unix.st_kind = S_REG; st_perm; _ } -> st_perm land 0o111 <> 0
  | _ -> false
  | exception Unix.Unix_error _ -> false

let stop mgr_clock process =
  (* terminate, wait 0.2 s, kill, wait 0.2 s: never an unbounded wait *)
  let wait () = ignore (Eio.Time.with_timeout mgr_clock 0.2 (fun () -> Ok (Eio.Process.await process))) in
  Eio.Cancel.protect (fun () ->
      (try Eio.Process.signal process Sys.sigterm with _ -> ());
      match Eio.Time.with_timeout mgr_clock 0.2 (fun () -> Ok (Eio.Process.await process)) with
      | Ok _ -> ()
      | Error `Timeout ->
          (try Eio.Process.signal process Sys.sigkill with _ -> ());
          wait ())

exception Over

let run_raw ~mgr ~clock ~executable cwd =
  if not (is_executable executable) then Gone
  else
    Eio.Switch.run @@ fun sw ->
    let out_r, out_w = Eio_unix.pipe sw in
    let null =
      Eio_unix.Fd.of_unix ~sw ~close_unix:true (Unix.openfile "/dev/null" [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0)
    in
    match Eio_unix.Resource.fd_opt out_w with
    | None -> Gone
    | Some out_fd -> (
        let spawned =
          try
            Ok
              (Eio_unix.Process.spawn_unix ~sw mgr
                 ~fds:[ (0, null, `Blocking); (1, out_fd, `Blocking); (2, null, `Blocking) ]
                 ~executable [ executable; cwd ])
          with Eio.Io _ | Unix.Unix_error _ -> Error ()
        in
        Eio_unix.Fd.close out_fd;
        match spawned with
        | Error () -> Gone
        | Ok process -> (
            let read () =
              let buffer = Buffer.create 4096 and chunk = Cstruct.create 65536 in
              let rec loop () =
                match Eio.Flow.single_read out_r chunk with
                | n ->
                    Buffer.add_string buffer (Cstruct.to_string ~len:n chunk);
                    if Buffer.length buffer > max_output_bytes then raise Over;
                    loop ()
                | exception End_of_file -> Buffer.contents buffer
              in
              loop ()
            in
            let violated () =
              stop clock process;
              Gone
            in
            match Eio.Time.with_timeout clock observer_timeout (fun () -> Ok (read ())) with
            | exception Over -> violated ()
            | exception (Eio.Cancel.Cancelled _ as c) ->
                stop clock process;
                raise c
            | Error `Timeout -> violated ()
            | Ok output -> (
                match Eio.Time.with_timeout clock observer_timeout (fun () -> Ok (Eio.Process.await process)) with
                | Error `Timeout -> violated ()
                | Ok (`Exited 0) -> Output output
                | Ok (`Exited _ | `Signaled _) -> Gone)))

let process_observer ~mgr ~clock =
  let run ~executable (cwd : Cwd.t) =
    match run_raw ~mgr ~clock ~executable (cwd :> string) with
    | Gone -> Unavailable
    | Output out -> if String.is_valid_utf_8 out then parse_observer_output out else Invalid_output
  in
  { installed = true; run }

let run_contextual_diff ~mgr ~clock ~gate ~executable (cwd : Cwd.t) =
  Eio.Semaphore.acquire gate;
  Fun.protect ~finally:(fun () -> Eio.Semaphore.release gate) @@ fun () ->
  match run_raw ~mgr ~clock ~executable (cwd :> string) with
  | Gone -> Diff_unavailable
  | Output out -> if String.is_valid_utf_8 out then parse_contextual_diff_output out else Diff_invalid_output

let collect_worktrees inventory ~root ~observed_at ~observer =
  let unavailable = { inventory with worktrees = Worktrees_unavailable { observed_at } } in
  match inventory.mesh_sessions with
  | Mesh_unavailable -> unavailable
  | Mesh_observed _ ->
      let executable = observer_path root in
      if observer.installed && not (is_executable executable) then unavailable
      else begin
        let gate = Eio.Semaphore.make max_observer_processes in
        let observe cwd =
          let result =
            try
              Eio.Semaphore.acquire gate;
              Fun.protect ~finally:(fun () -> Eio.Semaphore.release gate) (fun () -> observer.run ~executable cwd)
            with
            | Eio.Cancel.Cancelled _ as c -> raise c
            | _ -> Unavailable
          in
          (cwd, result)
        in
        let rows = Eio.Fiber.List.map observe (observed_cwds inventory) in
        { inventory with worktrees = Worktrees_observed { observed_at; rows } }
      end

(* ---- diff selectors *)

module Store = struct
  module Int_map = Map.Make (Int)

  type binding = { name : string; created : Number.t; cwd : Cwd.t; expires : float }

  type t = {
    key : string;
    random : int -> string;
    table : (string, int * binding) Hashtbl.t;
    mutable order : string Int_map.t;
    mutable next : int;
  }

  let create ~key ~random = { key; random; table = Hashtbl.create 64; order = Int_map.empty; next = 0 }
  let order t = t.order
  let set_order t m = t.order <- m

  let b64 raw = Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet raw

  let mac t nonce b =
    let body =
      Yojson.Safe.to_string
        (`Assoc
          [
            ("created", Number.to_json b.created);
            ("cwd", `String (b.cwd :> string));
            ("expires", `Float b.expires);
            ("name", `String b.name);
          ])
    in
    Digestif.SHA256.hmac_string ~key:t.key (nonce ^ "." ^ body)

  let remove t nonce =
    match Hashtbl.find_opt t.table nonce with
    | Some (seq, _) ->
        Hashtbl.remove t.table nonce;
        set_order t (Int_map.remove seq (order t))
    | None -> ()

  let prune t ~now =
    Hashtbl.fold (fun nonce (_, b) acc -> if b.expires < now then nonce :: acc else acc) t.table []
    |> List.iter (remove t);
    while Hashtbl.length t.table > max_diff_selectors do
      match Int_map.min_binding_opt (order t) with Some (_, nonce) -> remove t nonce | None -> assert false
    done

  let add t nonce b =
    (* Python's [move_to_end]: a repeated nonce moves to the end of the order. *)
    remove t nonce;
    t.next <- t.next + 1;
    Hashtbl.replace t.table nonce (t.next, b);
    set_order t (Int_map.add t.next nonce (order t))

  let attach t inventory ~now =
    match (inventory.mesh_sessions, inventory.worktrees) with
    | Mesh_observed { directories; unlocated }, worktrees ->
        let observed =
          match worktrees with
          | Worktrees_observed { rows; _ } ->
              List.filter_map (function cwd, Observed _ -> Some cwd | _ -> None) rows
          | Not_collected | Worktrees_unavailable _ -> []
        in
        let expires = now +. diff_selector_ttl in
        let directories =
          List.map
            (fun d ->
              match d.sessions with
              | first :: _ when List.mem d.cwd observed ->
                  let nonce = b64 (t.random 24) in
                  let binding = { name = first.name; created = first.created; cwd = d.cwd; expires } in
                  add t nonce binding;
                  { d with diff_selector = Selector.of_untrusted (nonce ^ "." ^ b64 (Digestif.SHA256.to_raw_string (mac t nonce binding))) }
              | _ -> d)
            directories
        in
        prune t ~now;
        { inventory with mesh_sessions = Mesh_observed { directories; unlocated } }
    | Mesh_unavailable, _ -> inventory

  let resolve_binding t selector ~now =
    match String.split_on_char '.' selector with
    | [ nonce; encoded ] -> (
        match Hashtbl.find_opt t.table nonce with
        | Some (_, b) when not (b.expires < now) -> (
            let encoded =
              if String.length encoded = 44 && encoded.[43] = '=' then String.sub encoded 0 43 else encoded
            in
            match Base64.decode ~pad:false ~alphabet:Base64.uri_safe_alphabet encoded with
            | Ok supplied
              when String.length supplied = 32
                   && Digestif.SHA256.equal (Digestif.SHA256.of_raw_string supplied) (mac t nonce b) ->
                Some b
            | _ -> None)
        | _ -> None)
    | _ -> None

  let resolve t selector ~now =
    Option.map (fun b -> (b.name, Number.to_json b.created, b.cwd)) (resolve_binding t selector ~now)

  let revalidate t selector ~live ~now =
    match (resolve_binding t selector ~now, live) with
    | Some b, `List sessions ->
        List.find_map
          (fun session ->
            match session with
            | `Assoc _
              when Pyjson.equal (Pyjson.get_or_null session "name") (`String b.name)
                   && Pyjson.equal (Pyjson.get_or_null session "created") (Number.to_json b.created)
                   && Pyjson.equal (Pyjson.get_or_null session "cwd") (`String (b.cwd :> string)) ->
                Some b.cwd
            | _ -> None)
          sessions
    | _ -> None
end

type diff_route = Diff_not_found | Diff_run of Cwd.t

let diff_route store ~has_query ~live ~selector ~now =
  if has_query then Diff_not_found
  else
    match live with
    | None -> Diff_not_found
    | Some live -> (
        match Store.revalidate store selector ~live ~now with Some cwd -> Diff_run cwd | None -> Diff_not_found)
