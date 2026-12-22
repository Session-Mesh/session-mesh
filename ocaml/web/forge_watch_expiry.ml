(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type threshold = Seven_days | One_day | Six_hours | One_hour
type warning = { expiry_date : string; threshold : threshold; due_at : float }
type account = { host : string; alias : string option }

type t = {
  path : string;
  lock : Eio.Mutex.t;
  sync_dir : Unix.file_descr -> unit;
  mutable pending_sync : bool;
}
type receipt = { host : string; alias : string option; date : string;
                 sent : string list; recipients : (string * string list) list }

let threshold_name = function
  | Seven_days -> "7d"
  | One_day -> "1d"
  | Six_hours -> "6h"
  | One_hour -> "1h"

let thresholds =
  [ (One_hour, 3600.); (Six_hours, 21600.); (One_day, 86400.); (Seven_days, 604800.) ]

let days_from_civil year month day =
  let year = if month <= 2 then year - 1 else year in
  let era = if year >= 0 then year / 400 else (year - 399) / 400 in
  let yoe = year - (era * 400) in
  let mp = month + (if month > 2 then -3 else 9) in
  let doy = ((153 * mp) + 2) / 5 + day - 1 in
  let doe = (yoe * 365) + (yoe / 4) - (yoe / 100) + doy in
  (era * 146097) + doe - 719468

let expiry_start date =
  let digits = String.for_all (function '0'..'9' -> true | _ -> false) in
  match String.split_on_char '-' date with
  | [ y; m; d ] when String.length y = 4 && String.length m = 2 && String.length d = 2
                     && List.for_all digits [ y; m; d ] ->
      (match int_of_string_opt y, int_of_string_opt m, int_of_string_opt d with
      | Some year, Some month, Some day when year >= 1 && month >= 1 && month <= 12 ->
          let leap = year mod 4 = 0 && (year mod 100 <> 0 || year mod 400 = 0) in
          let month_days = [| 31; (if leap then 29 else 28); 31; 30; 31; 30;
                              31; 31; 30; 31; 30; 31 |] in
          if day < 1 || day > month_days.(month - 1) then None
          else Some (float_of_int (days_from_civil year month day * 86400))
      | _ -> None)
  | _ -> None

let valid_date date = Option.is_some (expiry_start date)

let valid_account (account : account) =
  List.mem account.host [ "github.com"; "gitlab.com" ]
  && (match account.alias with
      | None -> true
      | Some alias -> Option.is_some (Mesh_forge_watch_api.account alias))

let valid_threshold name = List.mem name [ "7d"; "1d"; "6h"; "1h" ]
let valid_recipient key =
  String.length key = 64
  && String.for_all (function '0'..'9' | 'a'..'f' -> true | _ -> false) key

let read t =
  try
    let st = Unix.lstat t.path in
    if st.Unix.st_kind <> Unix.S_REG || st.st_uid <> Unix.geteuid ()
       || st.st_perm land 0o077 <> 0 || st.st_size > 262144
    then None
    else
      let text = In_channel.with_open_bin t.path In_channel.input_all in
      match Mesh_jsonl_value.decode_no_duplicates
              { max_bytes = 262144; max_depth = 8; invalid_utf8 = Reject } text with
      | Ok (`Assoc root) when List.sort compare (List.map fst root) = ["schema"; "sent"] ->
          let schema = List.assoc_opt "schema" root and rows_value = List.assoc_opt "sent" root in
          (match schema, rows_value with
          | Some (`Int (1 | 2)), Some (`List rows) ->
          let parse = function
            | `Assoc fields ->
                (match List.assoc_opt "host" fields, List.assoc_opt "alias" fields,
                       List.assoc_opt "expiry" fields, List.assoc_opt "thresholds" fields with
                | Some (`String host), Some alias, Some (`String expiry), Some (`List sent) ->
                    let alias = match alias with `Null -> Some None | `String s -> Some (Some s) | _ -> None in
                    let sent = List.map (function `String s -> s | _ -> "") sent in
                    let recipients = match List.assoc_opt "recipients" fields, schema with
                      | None, Some (`Int 1) -> Some []
                      | Some (`Assoc groups), Some (`Int 2) ->
                          let parse_group (name, keys) = match keys with
                            | `List keys when valid_threshold name ->
                                let keys = List.map (function `String key -> key | _ -> "") keys in
                                if List.for_all valid_recipient keys then Some (name, keys) else None
                            | _ -> None in
                          let groups = List.map parse_group groups in
                          if List.for_all Option.is_some groups then Some (List.map Option.get groups) else None
                      | _ -> None in
                    (match alias, recipients with
                    | Some alias, Some recipients when valid_account { host; alias } && Option.is_some (expiry_start expiry)
                                      && List.for_all valid_threshold sent ->
                        Some { host; alias; date = expiry; sent; recipients }
                    | _ -> None)
                | _ -> None)
            | _ -> None
          in
          let parsed = List.map parse rows in
          if List.for_all Option.is_some parsed then Some (List.map Option.get parsed) else None
          | _ -> None)
      | Ok _ | Error _ -> None
  with Unix.Unix_error (Unix.ENOENT, _, _) -> Some []
     | Unix.Unix_error _ | Sys_error _ -> None

let make_with_sync_dir ~path ~sync_dir =
  { path; lock = Eio.Mutex.create (); sync_dir; pending_sync = false }
let make ~path = make_with_sync_dir ~path ~sync_dir:Unix.fsync

let due ~now ~expiry_date =
  Option.bind (expiry_start expiry_date) (fun expiry ->
      thresholds |> List.find_map (fun (threshold, seconds) ->
          let due_at = expiry -. seconds in
          if now >= due_at && now < expiry then Some { expiry_date; threshold; due_at }
          else None))

let matching (account : account) expiry_date row =
  row.host = account.host && row.alias = account.alias && row.date = expiry_date

let warnings t ~now ~account ~expiry_date =
  match valid_account account, due ~now ~expiry_date with
  | false, _ | _, None -> []
  | true, Some warning ->
      Eio.Mutex.use_ro t.lock (fun () ->
          match read t with
          | None -> []
          | Some rows ->
              let sent =
                rows
                |> List.find_opt (matching account expiry_date)
                |> Option.fold ~none:[] ~some:(fun row -> row.sent)
              in
              if List.mem (threshold_name warning.threshold) sent then [] else [warning])

let recipients t ~account ~expiry_date threshold =
  Eio.Mutex.use_ro t.lock (fun () ->
      Option.map (fun rows ->
          match List.find_opt (matching account expiry_date) rows with
          | None -> []
          | Some row -> Option.value ~default:[] (List.assoc_opt (threshold_name threshold) row.recipients))
        (read t))

let sync_parent t =
  t.pending_sync <- true;
  try
    let fd = Unix.openfile (Filename.dirname t.path) [Unix.O_RDONLY; Unix.O_CLOEXEC] 0 in
    Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> t.sync_dir fd);
    t.pending_sync <- false;
    Ok ()
  with Unix.Unix_error _ -> Error `Unavailable

(* A visible receipt suppresses delivery even if its rename still needs syncing.
   Retry the directory operation alone, independently of recipient availability. *)
let retry_pending_sync t =
  Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
      if t.pending_sync then ignore (sync_parent t))

let update t ~(account : account) ~expiry_date change =
  if not (valid_account account) || Option.is_none (expiry_start expiry_date) then Error `Unavailable
  else
    Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
        match read t with
        | None -> Error `Unavailable
        | Some rows ->
            let matches = matching account expiry_date in
            let prior = Option.value
                ~default:{ host = account.host; alias = account.alias; date = expiry_date; sent = []; recipients = [] }
                (List.find_opt matches rows) in
            let row = change prior in
            (* A previous rename may be visible even when its directory sync failed. *)
            if row = prior then sync_parent t
            else
              (* The current cycle supersedes older expiry dates for this account. *)
              let next = row :: List.filter (fun old -> old.host <> account.host || old.alias <> account.alias) rows in
              let strings xs = `List (List.map (fun x -> `String x) xs) in
              let json_row row =
                `Assoc [ ("host", `String row.host);
                         ("alias", Option.fold ~none:`Null ~some:(fun a -> `String a) row.alias);
                         ("expiry", `String row.date);
                         ("thresholds", strings row.sent);
                         ("recipients", `Assoc (List.map (fun (name, keys) -> (name, strings keys)) row.recipients)) ]
              in
              let document = `Assoc [ ("schema", `Int 2); ("sent", `List (List.map json_row next)) ] in
              match Launch_settings.atomic_write t.path (Yojson.Safe.to_string document) 0o600 with
              | Ok () -> sync_parent t
              | Error _ -> Error `Unavailable)

let mark_recipient t ~account ~expiry_date threshold key =
  if not (valid_recipient key) then Error `Unavailable
  else update t ~account ~expiry_date (fun row ->
      let name = threshold_name threshold in
      let keys = Option.value ~default:[] (List.assoc_opt name row.recipients) in
      if List.mem key keys then row
      else { row with recipients = (name, key :: keys) :: List.remove_assoc name row.recipients })

let mark_sent t ~account ~expiry_date threshold =
  update t ~account ~expiry_date (fun row ->
      let name = threshold_name threshold in
      if List.mem name row.sent then row else
        { row with sent = name :: row.sent; recipients = [] })
