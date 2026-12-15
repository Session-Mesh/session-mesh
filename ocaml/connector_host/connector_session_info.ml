(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type row = {
  label : string;
  url : string;
  account : string option;
  tooltip : string option;
  revoke : string option;
  resume : string option;
  automatic : bool;
  not_watching_yet : bool;
  limit_reached : bool;
  restart_pending : bool;
}
type 'session prepared = ('session -> row list) list
type 'session provider = 'session -> ('session -> row list)
type 'session t = 'session provider list

let empty = []
let register providers provider = provider :: providers

let display_text ~limit text =
  let length = String.length text in
  let rec printable offset =
    if offset = length then true
    else
      let decoded = String.get_utf_8_uchar text offset in
      let codepoint = Uchar.to_int (Uchar.utf_decode_uchar decoded) in
      Uchar.utf_decode_is_valid decoded
      && codepoint >= 0x20 && (codepoint < 0x7f || codepoint >= 0xa0)
      && (codepoint < 0x2028 || codepoint > 0x202e)
      && (codepoint < 0x2066 || codepoint > 0x2069)
      && printable (offset + Uchar.utf_decode_length decoded)
  in
  length <= limit && String.trim text <> "" && printable 0

let safe_url url =
  String.length url <= 2048
  && String.starts_with ~prefix:"https://" url
  && String.for_all (fun c -> c > ' ' && c < '\127' && c <> '\\') url
  && not (String.contains url '?' || String.contains url '#')
  &&
  let uri = Uri.of_string url in
  let path = Uri.path uri in
  Option.fold ~none:false
    ~some:(fun host ->
      host <> ""
      && String.for_all
           (function 'a' .. 'z' | '0' .. '9' | '.' | '-' -> true | _ -> false)
           host)
    (Uri.host uri)
  && Uri.userinfo uri = None && Uri.port uri = None
  && String.starts_with ~prefix:"/" path
  && display_text ~limit:2048 (Uri.pct_decode path)
  && not (List.exists (fun part -> List.mem (Uri.pct_decode part) [ "."; ".." ])
            (String.split_on_char '/' path))
  && Uri.to_string (Uri.canonicalize uri) = url

let validate row =
  if display_text ~limit:1024 row.label && safe_url row.url then
    let account =
      Option.bind row.account (fun alias ->
          if display_text ~limit:32 alias then Some alias else None)
    in
    let tooltip = Option.bind row.tooltip (fun text ->
        if display_text ~limit:1024 text then Some text else None) in
    let grant_id value =
      Option.bind value (fun id ->
          Option.map Mesh_mail_ids.Hex32.to_string (Mesh_mail_ids.Hex32.of_string id)) in
    let revoke = grant_id row.revoke in
    (* a row is either active (stop) or stopped (resume), never both *)
    let resume = if revoke = None then grant_id row.resume else None in
    let not_watching_yet = row.not_watching_yet && revoke <> None in
    (* stopped at the event limit: a stopped row that offers no control *)
    let limit_reached = row.limit_reached && revoke = None && resume = None in
    let restart_pending = row.restart_pending && revoke = None && resume = None && not limit_reached in
    Some { row with account; tooltip; revoke; resume; not_watching_yet; limit_reached; restart_pending }
  else None

let guarded run input =
  match run input with
  | result -> Some result
  | exception (Eio.Cancel.Cancelled _ as error) -> raise error
  | exception _ -> None

let prepare providers session =
  List.filter_map (fun provider -> guarded provider session) providers

let rows prepared current =
  List.concat_map (fun publish ->
      match guarded publish current with
      | None -> []
      | Some rows -> List.filter_map validate (List.take 128 rows))
    prepared
  |> List.sort_uniq compare
  |> List.take 128
