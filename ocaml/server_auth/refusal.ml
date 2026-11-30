(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t =
  | Bad_request
  | Unauthorized
  | Redirect_to_login
  | Forbidden
  | Not_found
  | Method_not_allowed of Http_method.t list
  | Service_unavailable
  | Host_refused of string
  | Internal_error

type response = {
  status : int;
  headers : (string * string) list;
  body : string;
}

let text status reason extra =
  {
    status;
    headers = ("Content-Type", "text/plain; charset=utf-8") :: extra;
    body = Printf.sprintf "%d: %s" status reason;
  }

let to_response = function
  | Bad_request -> text 400 "Bad Request" []
  | Unauthorized -> text 401 "Unauthorized" []
  | Redirect_to_login -> text 302 "Found" [ ("Location", "/login") ]
  | Forbidden -> text 403 "Forbidden" []
  | Not_found -> text 404 "Not Found" []
  | Method_not_allowed allowed ->
      text 405 "Method Not Allowed"
        [
          ("Allow",
            (* aiohttp: ",".join(sorted(allowed_methods)) *)
            String.concat ","
              (List.sort_uniq String.compare
                 (List.map Http_method.to_string allowed)));
        ]
  | Service_unavailable -> text 503 "Service Unavailable" []
  | Host_refused message ->
      {
        status = 400;
        headers = [ ("Content-Type", "text/plain; charset=utf-8") ];
        body = message;
      }
  | Internal_error ->
      (* aiohttp's handle_error for an exception it did not expect *)
      {
        status = 500;
        headers =
          [
            ("Content-Type", "text/plain; charset=utf-8");
            ("Connection", "close");
          ];
        body = "500 Internal Server Error\n\nServer got itself in trouble";
      }

let equal a b =
  match (a, b) with
  | Method_not_allowed x, Method_not_allowed y ->
      List.length x = List.length y && List.for_all2 Http_method.equal x y
  | ( ( Bad_request | Unauthorized | Redirect_to_login | Forbidden | Not_found
      | Method_not_allowed _ | Service_unavailable | Host_refused _
      | Internal_error ),
      _ ) ->
      a = b
