(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* One private cache per HTTPS client. Bind a validator to every request
   header (including the credential) without retaining the headers. *)
let key url headers =
  let fields = List.map (fun (k, v) -> `List [ `String k; `String v ]) headers in
  let data = Yojson.Safe.to_string (`List (`String url :: fields)) in
  Digestif.SHA256.(to_raw_string (digest_string data))

type entry = { tag : string; content : string; mutable used : int }

let cache () =
  let pages = Hashtbl.create 128 in
  let bytes = ref 0 and tick = ref 0 in
  let touch entry =
    incr tick;
    entry.used <- !tick
  in
  let find k =
    let page = Hashtbl.find_opt pages k in
    Option.iter touch page;
    page
  in
  let remove k =
    match Hashtbl.find_opt pages k with
    | None -> ()
    | Some page ->
        bytes := !bytes - String.length page.content;
        Hashtbl.remove pages k
  in
  let save k tag content =
    remove k;
    let page = { tag; content; used = 0 } in
    touch page;
    Hashtbl.add pages k page;
    bytes := !bytes + String.length content;
    while !bytes > 32 * 1024 * 1024 || Hashtbl.length pages > 2048 do
      let oldest = Hashtbl.fold
        (fun k page ((_, age) as best) ->
          if page.used < age then (k, page.used) else best)
        pages (k, page.used)
      in
      remove (fst oldest)
    done
  in
  (find, save, remove)

let number = function
  | Some s when String.for_all (function '0' .. '9' -> true | _ -> false) s ->
      int_of_string_opt s
  | _ -> None

let pause_until ~now status header =
  let quota field =
    match number (header ("x-ratelimit-" ^ field)) with
    | None -> number (header ("ratelimit-" ^ field))
    | value -> value
  in
  (* Leave room for in-flight reads. Scale the reserve for small quotas. *)
  let reserve =
    match quota "limit" with
    | Some n -> max 1 (min 16 (n / 10))
    | None -> 1
  in
  let low = Option.fold ~none:false ~some:(fun n -> n <= reserve) (quota "remaining") in
  let retry = number (header "retry-after") in
  if low || status = 429 || Option.is_some retry then
    let reset = if low || status = 429 then quota "reset" else None in
    let deadline = max
      (Option.fold ~none:now ~some:float_of_int reset)
      (Option.fold ~none:now ~some:(fun n -> now +. float_of_int n) retry)
    in
    Some (if deadline > now then deadline else now +. 60.)
  else None

(* A validator comes from an untrusted response and is replayed as a
   request header. Accept one bounded, quoted entity tag only. *)
let valid_tag tag =
  let start = if String.starts_with ~prefix:"W/" tag then 2 else 0 in
  let len = String.length tag in
  len <= 1024 && len >= start + 2 && tag.[start] = '"' && tag.[len - 1] = '"'
  && String.for_all (fun c -> c >= '!' && c <= '~' && c <> '"')
       (String.sub tag (start + 1) (len - start - 2))

let wrap ~now send =
  let find, save, remove = cache () in
  let pauses = Hashtbl.create 8 in
  let ( let* ) = Result.bind in
  fun ~meth ~url ~headers ~body ->
    let host = Uri.host (Uri.of_string url) in
    let time = now () in
    Hashtbl.filter_map_inplace
      (fun _ until -> if until > time then Some until else None) pauses;
    if Hashtbl.mem pauses host then Error "Forge quota pause"
    else
      let k = key url headers in
      let cached = find k in
      let headers =
        match cached with
        | None -> headers
        | Some page -> ("If-None-Match", page.tag) :: headers
      in
      let* status, header, content = send ~meth ~url ~headers ~body in
      Option.iter
        (fun until ->
          let previous = Option.value ~default:0. (Hashtbl.find_opt pauses host) in
          Hashtbl.replace pauses host (max previous until))
        (pause_until ~now:(now ()) status header);
      let no_store =
        match header "cache-control" with
        | None -> false
        | Some value ->
            String.split_on_char ',' (String.lowercase_ascii value)
            |> List.exists (fun directive -> String.trim directive = "no-store")
      in
      if no_store then remove k;
      match status, cached with
      | 304, Some page -> Ok page.content
      | 200, _ ->
          (match header "etag" with
           | Some tag when not no_store && valid_tag tag -> save k tag content
           | _ -> remove k);
          Ok content
      | _ -> Error "Forge request failed"
