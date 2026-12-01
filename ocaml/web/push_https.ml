(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let timeout_seconds = 15.

type t = {
  post : url:string -> headers:(string * string) list -> body:string -> int;
}

exception Failed of string

(* "HTTP/1.1 201 Created" -> 201 *)
let status_of_line line =
  match String.split_on_char ' ' line with
  | version :: code :: _
    when String.length version >= 5
         && String.sub version 0 5 = "HTTP/"
         && String.length code = 3 -> (
      match int_of_string_opt code with
      | Some n when n >= 100 && n <= 999 -> n
      | Some _ | None -> raise (Failed "malformed status line"))
  | _ -> raise (Failed "malformed status line")

let request_head ~host ~target ~headers ~length =
  let b = Buffer.create 512 in
  Buffer.add_string b (Printf.sprintf "POST %s HTTP/1.1\r\nHost: %s\r\n" target host);
  List.iter
    (fun (name, value) ->
      if String.contains name '\r' || String.contains name '\n'
         || String.contains value '\r' || String.contains value '\n'
      then raise (Failed "header with a line break");
      Buffer.add_string b (Printf.sprintf "%s: %s\r\n" name value))
    headers;
  Buffer.add_string b
    (Printf.sprintf "Content-Length: %d\r\nConnection: close\r\n\r\n" length);
  Buffer.contents b

let create ~net ~clock ~log =
  Mirage_crypto_rng_unix.use_default ();
  let config =
    match Ca_certs.authenticator () with
    | Error (`Msg m) -> Error ("no trust anchors: " ^ m)
    | Ok authenticator -> (
        match Tls.Config.client ~authenticator () with
        | Ok c -> Ok c
        | Error (`Msg m) -> Error m)
  in
  (match config with
  | Error m -> log ("push: HTTPS client unavailable: " ^ m)
  | Ok _ -> ());
  let exchange config ~host ~dn ~target ~headers ~body =
    Eio.Switch.run @@ fun sw ->
    let addresses =
      Eio.Net.getaddrinfo_stream ~service:"443" net host
      |> List.filter (function `Tcp _ -> true | `Unix _ -> false)
    in
    let rec connect last = function
      | [] -> raise (Failed (Option.value last ~default:"no address"))
      | address :: rest -> (
          match Eio.Net.connect ~sw net address with
          | flow -> flow
          | exception (Eio.Cancel.Cancelled _ as c) -> raise c
          | exception exn -> connect (Some (Printexc.to_string exn)) rest)
    in
    let flow = connect None addresses in
    let tls = Tls_eio.client_of_flow config ~host:dn flow in
    Eio.Flow.copy_string
      (request_head ~host ~target ~headers ~length:(String.length body))
      tls;
    Eio.Flow.copy_string body tls;
    let input = Eio.Buf_read.of_flow tls ~max_size:65536 in
    status_of_line (Eio.Buf_read.line input)
  in
  let post ~url ~headers ~body =
    match config with
    | Error _ -> 0
    | Ok config -> (
        let uri = Uri.of_string url in
        match (Uri.scheme uri, Uri.host uri, Uri.port uri) with
        | Some "https", Some host, (None | Some 443) -> (
            match Result.bind (Domain_name.of_string host) Domain_name.host with
            | Error _ ->
                log (Printf.sprintf "push: %s unreachable: invalid host" host);
                0
            | Ok dn -> (
                let target =
                  match Uri.path_and_query uri with "" -> "/" | t -> t
                in
                match
                  Eio.Time.with_timeout_exn clock timeout_seconds (fun () ->
                      exchange config ~host ~dn ~target ~headers ~body)
                with
                | status -> status
                | exception (Eio.Cancel.Cancelled _ as c) -> raise c
                | exception Eio.Time.Timeout ->
                    log (Printf.sprintf "push: %s unreachable: timeout" host);
                    0
                | exception exn ->
                    (* one line: a certificate error prints the certificate *)
                    let text = Printexc.to_string exn in
                    let text =
                      match String.index_opt text '\n' with
                      | Some i -> String.sub text 0 i
                      | None -> text
                    in
                    log (Printf.sprintf "push: %s unreachable: %s" host text);
                    0))
        | _ ->
            log "push: not an https URL on port 443";
            0)
  in
  { post }

let post t = t.post
