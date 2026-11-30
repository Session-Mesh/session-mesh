(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t

module Owner = struct
  type t = unit

  let admit ~has_authorization ~has_cookie =
    if has_authorization then Error (G5_http.exn 401)
    else if not has_cookie then Error (G5_http.exn 401)
    else Ok ()
end

type body_request = {
  has_query : bool;
  content_type : string option;
  content_length : int option;
  read : limit:int -> string;
}

let bounded_json_object br ~limit =
  if br.has_query then Error (G5_http.exn 400)
  else if G5_http.content_type br.content_type <> "application/json" then
    Error (G5_http.exn 415 ~text:"Content-Type must be application/json")
  else
    match br.content_length with
    | Some declared when declared > limit ->
        Error (G5_http.request_too_large ~limit ~actual:declared)
    | _ -> (
        let raw = br.read ~limit:(limit + 1) in
        if String.length raw > limit then
          Error (G5_http.request_too_large ~limit ~actual:(String.length raw))
        else
          match G5_json.decode raw with
          | Some (`Assoc l) -> Ok l
          | _ -> Error (G5_http.exn 400 ~text:"JSON object expected"))

module Binding = struct
  type t = string

  let of_cookie_value v = Digestif.SHA256.(to_hex (digest_string v))
end

let elevation_cookie = "mesh_elev"
let elevation_seconds = 600
let max_failures = 5
let failure_window = 300.

module Elevation = struct
  type t = {
    entries : (string, float * string) Hashtbl.t;
    failures : float Queue.t;
  }

  let create () = { entries = Hashtbl.create 8; failures = Queue.create () }

  let purge t ~now =
    let dead =
      Hashtbl.fold
        (fun n (expiry, _) acc -> if expiry <= now then n :: acc else acc)
        t.entries []
    in
    List.iter (Hashtbl.remove t.entries) dead

  let seconds_left t ~now ~binding ~cookie =
    purge t ~now;
    match Hashtbl.find_opt t.entries (Option.value cookie ~default:"") with
    | Some (expiry, bound)
      when Digestif.SHA256.(equal (digest_string bound) (digest_string binding))
      ->
        max 0 (int_of_float (Float.ceil (expiry -. now)))
    | _ -> 0

  type active = unit

  let require t ~now ~binding ~cookie =
    if seconds_left t ~now ~binding ~cookie <= 0 then
      Error
        (G5_http.json ~status:403
           (`Assoc [ ("error", `String "elevation-required") ]))
    else Ok ()

  let elevate t () ~now ~binding ~secret ~new_nonce ~https ~body =
    if not (G5_json.has_exact_keys body [ "token" ]) then
      G5_http.exn 400 ~text:"Invalid fields"
    else begin
      while
        (not (Queue.is_empty t.failures))
        && Queue.peek t.failures <= now -. failure_window
      do
        ignore (Queue.pop t.failures)
      done;
      if Queue.length t.failures >= max_failures then begin
        let retry =
          max 1
            (int_of_float
               (Float.ceil (Queue.peek t.failures +. failure_window -. now)))
        in
        {
          (G5_http.json ~status:429
             (`Assoc
                [
                  ("error", `String "too-many-attempts");
                  ("retry_after", `Int retry);
                ]))
          with
          retry_after = Some retry;
        }
      end
      else if not (G5_http.secret_matches (List.assoc "token" body) secret) then begin
        Queue.add now t.failures;
        G5_http.json ~status:403 (`Assoc [ ("error", `String "wrong-token") ])
      end
      else begin
        Queue.clear t.failures;
        let nonce = new_nonce () in
        Hashtbl.replace t.entries nonce
          (now +. float_of_int elevation_seconds, binding);
        {
          (G5_http.json (`Assoc [ ("seconds_left", `Int elevation_seconds) ])) with
          cookie =
            Some
              (Set
                 {
                   name = elevation_cookie;
                   value = nonce;
                   max_age = elevation_seconds;
                   path = "/api/config";
                   secure = https;
                   http_only = true;
                   same_site_strict = true;
                 });
        }
      end
    end

  let revoke t () ~cookie ~body =
    if body <> [] then G5_http.exn 400 ~text:"Invalid fields"
    else begin
      Hashtbl.remove t.entries (Option.value cookie ~default:"");
      {
        (G5_http.json (`Assoc [ ("seconds_left", `Int 0) ])) with
        cookie = Some (Delete { name = elevation_cookie; path = "/api/config" });
      }
    end
end

type write_failure =
  | Conflict of { code : string; message : string }
  | Invalid of string
  | Unwritable of string

type 'a write = ('a, write_failure) result

type launch_deps = {
  lock : (unit -> G5_http.reply) -> G5_http.reply;
  elevation : unit -> (Elevation.active, G5_http.reply) result;
  body : limit:int -> ((string * tree) list, G5_http.reply) result;
  write_launch :
    revision:string -> enabled_agents:tree -> workspace_roots:tree -> unit write;
  write_runner : tree -> tree write;
  runner_projection : tree -> tree;
  launch_projection : unit -> tree;
  launch_revision : unit -> string option;
  options_revision : unit -> string;
  write_options :
    revision:string option -> changes:(string * string list) list -> unit write;
}

type option_rules = {
  known_agents : string list;
  parse_options : kind:string -> tree -> (string list, G5_http.reply) result;
  refusal : kind:string -> string list -> string option;
}

let unhandled = "500 Internal Server Error\n\nServer got itself in trouble"
let config_body_max = 32 * 1024
let elevation_body_max = 4096

let invalid message =
  G5_http.json ~status:400
    (`Assoc [ ("error", `String "invalid"); ("message", `String message) ])

let conflict ~revision code message =
  G5_http.json ~status:409
    (`Assoc
       [
         ("error", `String code);
         ("message", `String message);
         ("revision", match revision with Some r -> `String r | None -> `Null);
       ])

let write_runner deps changes =
  deps.lock (fun () ->
      match deps.elevation () with
      | Error r -> r
      | Ok _ -> (
          match deps.write_runner changes with
          | Error (Invalid m) -> invalid m
          | Error (Conflict _) | Error (Unwritable _) ->
              G5_http.exn 500 ~text:unhandled
          | Ok values ->
              G5_http.json
                (`Assoc [ ("runner_settings", deps.runner_projection values) ])))

let launch deps (_ : Owner.t) =
  match deps.elevation () with
  | Error r -> r
  | Ok _ -> (
      match deps.body ~limit:config_body_max with
      | Error r -> r
      | Ok body -> (
          if G5_json.has_exact_keys body [ "settings" ] then
            write_runner deps (List.assoc "settings" body)
          else if
            not
              (G5_json.has_exact_keys body
                 [ "revision"; "enabled_agents"; "workspace_roots" ])
          then G5_http.exn 400 ~text:"Invalid fields"
          else
            match List.assoc "revision" body with
            | `String revision ->
                deps.lock (fun () ->
                    match deps.elevation () with
                    | Error r -> r
                    | Ok _ -> (
                        match
                          deps.write_launch ~revision
                            ~enabled_agents:(List.assoc "enabled_agents" body)
                            ~workspace_roots:(List.assoc "workspace_roots" body)
                        with
                        | Error (Conflict { code; message }) ->
                            conflict ~revision:(deps.launch_revision ()) code
                              message
                        | Error (Invalid m) -> invalid m
                        | Error (Unwritable _) ->
                            G5_http.exn 500 ~text:unhandled
                        | Ok () ->
                            G5_http.json
                              (`Assoc [ ("launch", deps.launch_projection ()) ])
                        ))
            | _ -> G5_http.exn 400 ~text:"Invalid fields"))

let agent_option_changes rules (value : tree) =
  match value with
  | `Assoc l when List.length l <= List.length rules.known_agents ->
      let rec go acc = function
        | [] -> Ok (List.rev acc)
        | (kind, options) :: rest -> (
            if not (List.mem kind rules.known_agents) then
              Error (G5_http.exn 400 ~text:("Unknown agent preset: " ^ kind))
            else
              match rules.parse_options ~kind options with
              | Error r -> Error r
              | Ok tokens -> (
                  match rules.refusal ~kind tokens with
                  | Some refused ->
                      Error
                        (G5_http.exn 400
                           ~text:
                             (Printf.sprintf
                                "Launch refused: %s is not allowed in the \
                                 launch options (it removes the agent's \
                                 approvals or its sandbox, or it picks its \
                                 conversation)"
                                refused))
                  | None -> go ((kind, tokens) :: acc) rest))
      in
      go [] l
  | _ -> Error (G5_http.exn 400 ~text:"Invalid fields")

let launch_options deps rules (_ : Owner.t) =
  match deps.elevation () with
  | Error r -> r
  | Ok _ -> (
      match deps.body ~limit:config_body_max with
      | Error r -> r
      | Ok body -> (
          if not (G5_json.has_exact_keys body [ "revision"; "agent_options" ])
          then G5_http.exn 400 ~text:"Invalid fields"
          else
            match List.assoc "revision" body with
            | `String revision -> (
                match
                  agent_option_changes rules (List.assoc "agent_options" body)
                with
                | Error r -> r
                | Ok changes ->
                    deps.lock (fun () ->
                        match deps.elevation () with
                        | Error r -> r
                        | Ok _ -> (
                            let revision =
                              if revision = "" then None else Some revision
                            in
                            match deps.write_options ~revision ~changes with
                            | Error (Conflict { code; message }) ->
                                conflict
                                  ~revision:(Some (deps.options_revision ()))
                                  code message
                            | Error (Invalid m) -> invalid m
                            | Error (Unwritable m) ->
                                G5_http.json ~status:500
                                  (`Assoc
                                     [
                                       ("error", `String "unwritable");
                                       ( "message",
                                         `String
                                           ("the options file cannot be \
                                             written: " ^ m) );
                                     ])
                            | Ok () ->
                                G5_http.json
                                  (`Assoc
                                     [ ("launch", deps.launch_projection ()) ])))
                )
            | _ -> G5_http.exn 400 ~text:"Invalid fields"))
