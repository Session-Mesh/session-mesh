(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type threshold = Seven_days | One_day | Six_hours | One_hour
type warning = { expiry_date : string; threshold : threshold; due_at : float }
type account = { host : string; alias : string option }

type t = { path : string; lock : Eio.Mutex.t }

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
  match String.split_on_char '-' date with
  | [ y; m; d ] when String.length y = 4 && String.length m = 2 && String.length d = 2 ->
      (match int_of_string_opt y, int_of_string_opt m, int_of_string_opt d with
      | Some year, Some month, Some day when month >= 1 && month <= 12 ->
          let leap = year mod 4 = 0 && (year mod 100 <> 0 || year mod 400 = 0) in
          let month_days = [| 31; (if leap then 29 else 28); 31; 30; 31; 30;
                              31; 31; 30; 31; 30; 31 |] in
          if day < 1 || day > month_days.(month - 1) then None
          else Some (float_of_int (days_from_civil year month day * 86400))
      | _ -> None)
  | _ -> None

let valid_date date = Option.is_some (expiry_start date)

let valid_account account =
  List.mem account.host [ "github.com"; "gitlab.com" ]
  && (match account.alias with
      | None -> true
      | Some alias -> Option.is_some (Mesh_forge_watch_api.account alias))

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
          | Some (`Int 1), Some (`List rows) ->
          let parse = function
            | `Assoc fields ->
                (match List.assoc_opt "host" fields, List.assoc_opt "alias" fields,
                       List.assoc_opt "expiry" fields, List.assoc_opt "thresholds" fields with
                | Some (`String host), Some alias, Some (`String expiry), Some (`List sent) ->
                    let alias = match alias with `Null -> Some None | `String s -> Some (Some s) | _ -> None in
                    let sent = List.map (function `String s -> s | _ -> "") sent in
                    (match alias with
                    | Some alias when valid_account { host; alias } && Option.is_some (expiry_start expiry)
                                      && List.for_all (fun x -> List.mem x ["7d"; "1d"; "6h"; "1h"]) sent ->
                        Some (host, alias, expiry, sent)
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

let make ~path = { path; lock = Eio.Mutex.create () }

let warnings t ~now ~account ~expiry_date =
  match valid_account account, expiry_start expiry_date with
  | false, _ | _, None -> []
  | true, Some expiry ->
      Eio.Mutex.use_ro t.lock (fun () ->
          match read t with
          | None -> []
          | Some rows ->
              let sent =
                rows
                |> List.find_opt (fun (host, alias, date, _) ->
                       host = account.host && alias = account.alias && date = expiry_date)
                |> Option.fold ~none:[] ~some:(fun (_, _, _, values) -> values)
              in
              thresholds
              |> List.find_map (fun (threshold, seconds) ->
                     let name = threshold_name threshold in
                     let due_at = expiry -. seconds in
                     if now >= due_at && not (List.mem name sent) then
                       Some { expiry_date; threshold; due_at }
                     else None)
              |> Option.to_list)

let mark_sent t ~account ~expiry_date threshold =
  if not (valid_account account) || Option.is_none (expiry_start expiry_date) then Error `Unavailable
  else
    Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
        match read t with
        | None -> Error `Unavailable
        | Some rows ->
            let name = threshold_name threshold in
            let matching (host, alias, date, _) =
              host = account.host && alias = account.alias && date = expiry_date
            in
            let prior = List.find_opt matching rows in
            let sent = Option.fold ~none:[] ~some:(fun (_, _, _, values) -> values) prior in
            if List.mem name sent then Ok ()
            else
              let next =
                (account.host, account.alias, expiry_date, name :: sent)
                :: List.filter (fun row -> not (matching row)) rows
              in
              let json_row (host, alias, expiry, values) =
                `Assoc [ ("host", `String host);
                         ("alias", Option.fold ~none:`Null ~some:(fun a -> `String a) alias);
                         ("expiry", `String expiry);
                         ("thresholds", `List (List.map (fun x -> `String x) values)) ]
              in
              let document = `Assoc [ ("schema", `Int 1); ("sent", `List (List.map json_row next)) ] in
              match Launch_settings.atomic_write t.path (Yojson.Safe.to_string document) 0o600 with
              | Ok () -> Ok ()
              | Error _ -> Error `Unavailable)
