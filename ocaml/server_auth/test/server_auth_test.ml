(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Differential tests against vectors the Python modules computed
   (python-auth-vectors.tsv: cookiegen, sessiontoken, server.secret_matches,
   aiohttp's cookie parsing, and the real auth_mw behind an aiohttp server),
   and structural tests of the route registry against server.py's route table
   (python-routes.txt). Both files are generated outside the repository; see
   the pull request for the commands. *)

open Mesh_server_auth

(* ------------------------------------------------------------------ vectors *)

let unescape defines field =
  if field = "-" then ""
  else
    let expanded =
      let b = Buffer.create (String.length field) in
      let n = String.length field in
      let rec go i =
        if i >= n then ()
        else if i + 1 < n && field.[i] = '$' && field.[i + 1] = '{' then (
          let j = String.index_from field i '}' in
          let name = String.sub field (i + 2) (j - i - 2) in
          Buffer.add_string b (List.assoc name defines);
          go (j + 1))
        else (
          Buffer.add_char b field.[i];
          go (i + 1))
      in
      go 0;
      Buffer.contents b
    in
    let b = Buffer.create (String.length expanded) in
    let n = String.length expanded in
    let rec go i =
      if i >= n then ()
      else if expanded.[i] = '%' then (
        Buffer.add_char b
          (Char.chr (int_of_string ("0x" ^ String.sub expanded (i + 1) 2)));
        go (i + 3))
      else (
        Buffer.add_char b expanded.[i];
        go (i + 1))
    in
    go 0;
    Buffer.contents b

let vectors =
  lazy
    (let ic = open_in_bin "python-auth-vectors.tsv" in
     let rec read acc =
       match input_line ic with
       | line -> read (String.split_on_char '\t' line :: acc)
       | exception End_of_file ->
           close_in ic;
           List.rev acc
     in
     let rows = read [] in
     let defines =
       List.filter_map
         (function [ "define"; n; v ] -> Some (n, v) | _ -> None)
         rows
     in
     let decode = unescape defines in
     (decode, rows))

let rows kind =
  let decode, rows = Lazy.force vectors in
  List.filter_map
    (function
      | k :: fields when k = kind -> Some (List.map decode fields) | _ -> None)
    rows

let define name =
  let decode, rows = Lazy.force vectors in
  List.find_map
    (function [ "define"; n; v ] when n = name -> Some (decode v) | _ -> None)
    rows
  |> Option.get

let master () =
  match Master_token.of_file_text (define "MASTER" ^ "\n") with
  | Ok t -> t
  | Error _ -> Alcotest.fail "the probe's master token is refused"

let generation n =
  match Mesh_generation.parse (string_of_int n) with
  | Some g -> g
  | None -> Alcotest.fail "generation"

(* ------------------------------------------------------------ token values *)

let test_cookie_values () =
  let checked = ref 0 in
  List.iter
    (function
      | [ token; gen; expected ] ->
          let token =
            match Master_token.of_file_text token with
            | Ok t -> t
            | Error _ -> Alcotest.fail "token"
          in
          let gen =
            match Mesh_generation.parse gen with
            | Some g -> g
            | None -> Alcotest.fail gen
          in
          Alcotest.(check string)
            "cookie value" expected
            (Master_token.cookie_value token gen);
          incr checked
      | _ -> Alcotest.fail "row")
    (rows "cookie_value");
  Alcotest.(check bool) "vectors read" true (!checked >= 8)

let test_generation_parse () =
  List.iter
    (function
      | [ text; expected ] -> (
          match (Mesh_generation.parse text, expected) with
          | Some g, "none" ->
              Alcotest.failf "%S: OCaml reads %d where Python refuses" text
                (g :> int)
          | Some g, v ->
              Alcotest.(check string) text v (string_of_int (g :> int))
          | None, "none" -> ()
          | None, v ->
              (* Stricter only where Mesh_generation documents it: non-ASCII
                 digits or spaces, and values above max_int. Either way the
                 file is repaired and every cookie refused. *)
              let ascii = String.for_all (fun c -> Char.code c < 128) text in
              let oversize = int_of_string_opt v = None in
              Alcotest.(check bool)
                (Printf.sprintf "%S (%s): only non-ASCII or oversize refused"
                   text v)
                true
                ((not ascii) || oversize))
      | _ -> Alcotest.fail "row")
    (rows "generation")

let test_session_tokens () =
  let token = master () in
  List.iter
    (function
      | [ name; nonce; expected ] ->
          Alcotest.(check string)
            "issue" expected
            (Master_token.session_token_issue token ~name ~nonce)
      | _ -> Alcotest.fail "row")
    (rows "issue");
  List.iter
    (function
      | [ candidate; expected ] ->
          let got =
            match Session_token.signed token candidate with
            | None -> "none"
            | Some c ->
                Session_token.Session_name.to_string
                  (Session_token.claim_name c)
                ^ " "
                ^ Session_token.Nonce.to_string (Session_token.claim_nonce c)
          in
          Alcotest.(check string) (String.escaped candidate) expected got
      | _ -> Alcotest.fail "row")
    (rows "signed")

let test_secret_matches () =
  List.iter
    (function
      | [ candidate; secret; expected ] ->
          Alcotest.(check bool)
            (String.escaped candidate) (expected = "1")
            (Master_token.secret_matches ~candidate secret)
      | _ -> Alcotest.fail "row")
    (rows "secret")

let test_view_capabilities () =
  let token = master () in
  List.iter
    (function
      | [ mode; exp; scope; expected ] ->
          let mode =
            if mode = "f" then View_capability.File
            else View_capability.Directory
          in
          Alcotest.(check string)
            scope expected
            (View_capability.mac token mode ~expiry:(int_of_string exp) ~scope)
      | _ -> Alcotest.fail "row")
    (rows "view_mac");
  let stricter = ref 0 in
  List.iter
    (function
      | [ cap; expected ] -> (
          let got =
            match View_capability.parse ~now:1800000000.5 cap with
            | Ok c ->
                Printf.sprintf "%s %d %s"
                  (match View_capability.mode c with
                  | View_capability.File -> "f"
                  | View_capability.Directory -> "d")
                  (View_capability.expiry c)
                  (String.sub cap (String.length cap - 32) 32)
            | Error `Expired -> "expired"
            | Error `Forbidden -> "forbidden"
          in
          match (got, expected) with
          | g, e when g = e -> ()
          | "forbidden", _
            when not (String.for_all (fun c -> Char.code c < 128) cap) ->
              incr stricter
          | g, e -> Alcotest.failf "%S: Python %s, OCaml %s" cap e g)
      | _ -> Alcotest.fail "row")
    (rows "view_parse");
  Alcotest.(check int)
    "only the non-ASCII digits refused by OCaml alone" 1 !stricter;
  (* covers: the MAC of the scope it was issued for, nothing else, over every
     MAC vector of Python (both modes). The parsed capability holds the MAC of
     the text, so a wrongly stored MAC fails here. *)
  List.iter
    (function
      | [ mode; exp; scope; mac ] -> (
          match
            View_capability.parse ~now:0.
              (Printf.sprintf "v2.%s.%s.%s" mode exp mac)
          with
          | Error (`Expired | `Forbidden) -> Alcotest.fail ("parse " ^ scope)
          | Ok c ->
              Alcotest.(check bool)
                ("own scope " ^ scope) true
                (View_capability.covers token c ~scope);
              Alcotest.(check bool)
                ("other scope " ^ scope) false
                (View_capability.covers token c ~scope:(scope ^ "x")))
      | _ -> Alcotest.fail "row")
    (rows "view_mac")

(* ------------------------------------------------------------ cookie header *)

let view ?(meth = Http_method.Get) ?(peer = Request_view.Loopback) target
    headers =
  let target =
    match Request_target.parse target with
    | Ok t -> t
    | Error `Bad_target -> Alcotest.fail target
  in
  match
    Request_view.make ~meth ~target ~headers ~peer ~scheme:Request_view.Http
  with
  | Ok v -> v
  | Error (`Missing_host | `Duplicate_host) -> Alcotest.fail "host"

let test_cookie_header_fuzz () =
  let secret = define "SECRET" in
  let stricter = ref 0 and same = ref 0 in
  List.iter
    (function
      | [ header; python ] ->
          let request = view "/" [ ("Host", "h"); ("Cookie", header) ] in
          let ocaml =
            match Owner_cookie.find request with
            | Owner_cookie.Value v ->
                Master_token.secret_matches ~candidate:v secret
            | Owner_cookie.Absent | Owner_cookie.Ambiguous -> false
          in
          if ocaml && python <> "1" then
            Alcotest.failf
              "false allow: OCaml accepts cookie header %S, Python refuses"
              header
          else if python = "1" && not ocaml then (
            (* Each OCaml-only refusal is one of the documented strict cases. *)
            let pairs =
              List.length
                (List.filter
                   (fun p ->
                     match String.index_opt p '=' with
                     | Some i -> String.trim (String.sub p 0 i) = "mesh_auth"
                     | None -> false)
                   (String.split_on_char ';' header))
            in
            if
              not
                (String.contains header '"' || String.contains header '\\'
               || String.contains header ',' || pairs > 1)
            then Alcotest.failf "unclassified OCaml-only refusal: %S" header;
            incr stricter)
          else incr same
      | _ -> Alcotest.fail "row")
    (rows "cookie_header");
  Printf.printf "cookie headers: %d agree, %d refused only by OCaml\n" !same
    !stricter;
  Alcotest.(check bool) "fuzzed headers read" true (!same + !stricter >= 1500)

(* -------------------------------------------------------------- admission *)

let sessions_fixture () =
  let nonce_a = "0123456789abcdef0123456789abcdef"
  and nonce_b = "fedcba9876543210fedcba9876543210" in
  Session_token.Listed_session.
    [
      make ~name:"alpha" ~nonce:(Some nonce_a) ~created:(Some 1700000000.5);
      make ~name:"beta" ~nonce:(Some nonce_b) ~created:None (* created: true *);
      make ~name:"gamma" ~nonce:None (* nonce: 123 *) ~created:(Some 7.);
      make ~name:"delta" ~nonce:None ~created:(Some 2.);
      make ~name:"omega" ~nonce:(Some nonce_b) ~created:(Some 9.25);
    ]

let temp_dir () =
  let dir =
    Filename.concat
      (Filename.get_temp_dir_name ())
      (Printf.sprintf "server-auth-%d-%d" (Unix.getpid ()) (Random.bits ()))
  in
  Unix.mkdir dir 0o700;
  dir

let legacy_owner ~generation_text =
  let dir = temp_dir () in
  let path = Filename.concat dir "cookie-generation" in
  let oc = open_out_bin path in
  output_string oc generation_text;
  close_out oc;
  let cache = Legacy_owner.Generation_cache.create ~warn:ignore path in
  (Legacy_owner.create (master ()) cache, path)

module Admit = Auth.Admit (Legacy_owner)

type outcome = Admitted of string | Refused of int * string

let outcome_of = function
  | Ok (Auth.Agent_request r) ->
      Admitted
        (Session_token.Session_name.to_string
           (Session_token.live_session (Auth.agent_session r)))
  | Ok (Auth.Owner_request _ | Auth.Open _) -> Admitted ""
  | Error refusal ->
      let r = Refusal.to_response refusal in
      Refused
        ( r.status,
          Option.value ~default:"" (List.assoc_opt "Location" r.headers) )

(* Admission must keep the kind of proof apart: [Open] only on a public path or
   a signed-link prefix, never on a route that needs the owner. Dispatch would
   refuse a wrong [Open] through [Auth.guard], but admission must not rely on
   it. *)
let check_proof_kind target admitted =
  (
      let path = Request_target.path target in
      let starts p =
        String.length path >= String.length p
        && String.sub path 0 (String.length p) = p
      in
      let public =
        List.mem path Auth.public_paths || starts "/view/"
        || starts "/viewlib/"
      in
      match admitted with
      | Ok (Auth.Open _) when not public ->
          Alcotest.failf "%S admitted as Open, not public" (Request_target.raw target)
      | Ok (Auth.Owner_request _) when public ->
          Alcotest.failf "%S admitted as Owner on a public path" (Request_target.raw target)
      | Ok (Auth.Open _ | Auth.Owner_request _ | Auth.Agent_request _)
      | Error _ -> ())

let show = function
  | Admitted s -> "200 " ^ s
  | Refused (status, location) -> Printf.sprintf "%d %s" status location

let fragments () =
  let decode, rows = Lazy.force vectors in
  List.filter_map
    (function
      | [ "fragment"; id; flat ] ->
          let headers =
            String.split_on_char '\x1e' (decode flat)
            |> List.map (fun pair ->
                match String.index_opt pair '\x1f' with
                | Some i ->
                    ( String.sub pair 0 i,
                      String.sub pair (i + 1) (String.length pair - i - 1) )
                | None -> Alcotest.fail "fragment")
          in
          Some (id, headers)
      | _ -> None)
    rows

(* Why OCaml may refuse a request Python admits (or refuse it differently):
   each is a documented stricter choice. Two Origin headers only count where
   the Origin check runs (any method but GET) and OCaml answered 403. *)
let stricter_reason ~meth ~ocaml ~target ~headers =
  let count name =
    List.length
      (List.filter (fun (n, _) -> String.lowercase_ascii n = name) headers)
  in
  let cookie_has c =
    List.exists
      (fun (n, v) -> String.lowercase_ascii n = "cookie" && String.contains v c)
      headers
  in
  match Request_target.parse target with
  | Error `Bad_target -> Some "target refused"
  | Ok _ ->
      if count "authorization" > 1 then Some "two Authorization headers"
      else if count "cookie" > 1 then Some "two Cookie headers"
      else if
        count "origin" > 1
        && meth <> "GET"
        && match ocaml with Refused (403, _) -> true | Admitted _ | Refused _ -> false
      then Some "two Origin headers"
      else if cookie_has '"' then Some "quoted cookie"
      else
        let pairs =
          List.concat_map
            (fun (n, v) ->
              if String.lowercase_ascii n = "cookie" then
                String.split_on_char ';' v
              else [])
            headers
        in
        let mesh_auth =
          List.filter
            (fun p ->
              match String.index_opt p '=' with
              | Some i -> String.trim (String.sub p 0 i) = "mesh_auth"
              | None -> false)
            pairs
        in
        if List.length mesh_auth > 1 then Some "two mesh_auth pairs" else None

let test_admission_differential () =
  let owner, _ = legacy_owner ~generation_text:"3\n" in
  let config proxy_trust = { Auth.session_key = master (); proxy_trust } in
  let fragments = fragments () in
  let sessions = sessions_fixture () in
  let agree = ref 0 and stricter = Hashtbl.create 8 in
  List.iter
    (function
      | [ peer; trust; meth; target; ids; status; location; session ] ->
          let headers =
            if ids = "" then []
            else
              List.concat_map
                (fun id -> List.assoc id fragments)
                (String.split_on_char ',' ids)
          in
          let python =
            if status = "200" then Admitted session
            else Refused (int_of_string status, location)
          in
          let peer =
            if peer = "R" then Request_view.Remote else Request_view.Loopback
          in
          let trust =
            if trust = "T" then Origin.Trust_forwarded_host
            else Origin.Keep_host_proxies_only
          in
          let ocaml =
            match (Http_method.of_string meth, Request_target.parse target) with
            | Error `Bad_method, _ | _, Error `Bad_target -> Refused (400, "")
            | Ok meth, Ok target -> (
                match
                  Request_view.make ~meth ~target ~headers ~peer
                    ~scheme:Request_view.Http
                with
                | Error (`Missing_host | `Duplicate_host) -> Refused (400, "")
                | Ok request ->
                    let admitted =
                      Admit.decide (config trust) owner
                        ~list_sessions:(fun () -> Ok sessions)
                        request
                    in
                    check_proof_kind target admitted;
                    outcome_of admitted)
          in
          (* A HEAD response has no body: the probe cannot see the session. *)
          let ocaml =
            match ocaml with
            | Admitted _ when meth = "HEAD" -> Admitted ""
            | o -> o
          in
          let describe () =
            Printf.sprintf "%s %s %s [%s]: Python %s, OCaml %s" meth target
              (match trust with
              | Origin.Trust_forwarded_host -> "trust"
              | Origin.Keep_host_proxies_only -> "")
              (String.concat "; "
                 (List.map (fun (n, v) -> n ^ ": " ^ v) headers))
              (show python) (show ocaml)
          in
          if ocaml = python then incr agree
          else (
            (match (ocaml, python) with
            | Admitted _, Refused _ ->
                Alcotest.failf "FALSE ALLOW: %s" (describe ())
            | Admitted a, Admitted b when a <> b ->
                Alcotest.failf "other session: %s" (describe ())
            | (Admitted _ | Refused _), _ -> ());
            match stricter_reason ~meth ~ocaml ~target ~headers with
            | Some reason ->
                Hashtbl.replace stricter reason
                  (1
                  + Option.value ~default:0 (Hashtbl.find_opt stricter reason))
            | None -> Alcotest.failf "divergence: %s" (describe ()))
      | _ -> Alcotest.fail "row")
    (rows "http");
  Printf.printf "admission: %d vectors agree with auth_mw\n" !agree;
  Hashtbl.iter
    (fun reason n -> Printf.printf "  stricter (%s): %d\n" reason n)
    stricter;
  Alcotest.(check bool) "vectors read" true (!agree > 8000)

(* ------------------------------------------------------------ owner proofs *)

let test_logout_all_revokes () =
  let owner, path = legacy_owner ~generation_text:"0\n" in
  let cookie =
    match Legacy_owner.cookie_value owner with
    | Ok v -> v
    | Error e -> Alcotest.fail e
  in
  let request =
    view "/api/sessions" [ ("Host", "h"); ("Cookie", "mesh_auth=" ^ cookie) ]
  in
  Alcotest.(check bool)
    "cookie proves the owner" true
    (Legacy_owner.prove owner request <> None);
  (match Legacy_owner.revoke_browser_sessions owner with
  | Ok () -> ()
  | Error (`Revocation_failed e) -> Alcotest.fail e);
  Alcotest.(check bool)
    "sign-in with the token" true
    (Legacy_owner.sign_in owner ~scheme:Request_view.Https (define "MASTER")
    = Ok
        [
          "mesh_auth="
          ^ Result.get_ok (Legacy_owner.cookie_value owner)
          ^ "; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict; Secure";
        ]);
  Alcotest.(check bool)
    "sign-in refused" true
    (Legacy_owner.sign_in owner ~scheme:Request_view.Http "wrong"
    = Error `Refused);
  Alcotest.(check bool) "revoked" true (Legacy_owner.prove owner request = None);
  let bearer =
    view "/api/sessions"
      [ ("Host", "h"); ("Authorization", "Bearer " ^ define "MASTER") ]
  in
  Alcotest.(check bool)
    "machine credential untouched" true
    (Legacy_owner.prove owner bearer = Some Auth.Machine_bearer);
  (* A generation raised from outside (the CLI) is seen on the next request. *)
  let fresh =
    match Legacy_owner.cookie_value owner with
    | Ok v -> v
    | Error e -> Alcotest.fail e
  in
  let oc = open_out_bin (path ^ ".new") in
  output_string oc "9\n";
  close_out oc;
  Unix.rename (path ^ ".new") path;
  let request =
    view "/api/sessions" [ ("Host", "h"); ("Cookie", "mesh_auth=" ^ fresh) ]
  in
  Alcotest.(check bool)
    "external bump seen" true
    (Legacy_owner.prove owner request = None);
  ignore (generation 0)

(* logout-all lands between the generation read and the cache's stat: the
   cache must keep the key it took before the read, so the next request reads
   the new generation and the old cookie stops working at once. *)
let test_generation_race () =
  let dir = temp_dir () in
  let path = Filename.concat dir "cookie-generation" in
  let oc = open_out_bin path in
  output_string oc "0\n";
  close_out oc;
  let bump_during_read = ref true in
  let read ~warn p =
    let value = Mesh_generation.read ~warn p in
    if !bump_during_read then (
      bump_during_read := false;
      match Mesh_generation.bump ~warn p with
      | Ok _ -> ()
      | Error e -> Alcotest.fail e);
    value
  in
  let cache = Legacy_owner.Generation_cache.create ~read ~warn:ignore path in
  let owner = Legacy_owner.create (master ()) cache in
  let old_cookie =
    match Legacy_owner.cookie_value owner with
    | Ok v -> v
    | Error e -> Alcotest.fail e
  in
  Alcotest.(check bool)
    "the read saw generation 0" true
    (old_cookie = Master_token.cookie_value (master ()) (generation 0));
  Alcotest.(check bool)
    "the next request reads generation 1" true
    (Legacy_owner.Generation_cache.current cache = Ok (generation 1));
  let request =
    view "/api/sessions" [ ("Host", "h"); ("Cookie", "mesh_auth=" ^ old_cookie) ]
  in
  Alcotest.(check bool)
    "the revoked cookie proves nothing" true
    (Legacy_owner.prove owner request = None)

(* A test double of the owner authority: the signature is all admission needs,
   so a passkey-based provider can replace Legacy_owner. *)
module Double = struct
  type t = Auth.owner_evidence option

  let prove t _ = t

  type sign_in_proof = unit

  let sign_in _ ~scheme:_ () = Ok [ "double=1" ]
  let sign_out_cookies = [ "double=; Max-Age=0" ]
  let revoke_browser_sessions _ = Ok ()
end

module Admit_double = Auth.Admit (Double)

let admit_double evidence ?(meth = Http_method.Get)
    ?(list = fun () -> Error `Unavailable) target headers =
  Admit_double.decide
    {
      Auth.session_key = master ();
      proxy_trust = Origin.Keep_host_proxies_only;
    }
    evidence
    ~list_sessions:list
    (view ~meth target (("Host", "h") :: headers))

let test_owner_browser_class () =
  let browser = Some (Auth.Browser_session { authorization_header = false }) in
  let with_header =
    Some (Auth.Browser_session { authorization_header = true })
  in
  let guard evidence headers =
    Result.bind
      (admit_double evidence "/api/config" headers)
      (Auth.guard Auth.Owner_browser)
    |> Result.is_ok
  in
  Alcotest.(check bool) "browser session" true (guard browser []);
  Alcotest.(check bool)
    "browser session and Authorization" false
    (guard with_header [ ("Authorization", "Basic x") ]);
  Alcotest.(check bool)
    "machine bearer" false
    (guard (Some Auth.Machine_bearer) []);
  Alcotest.(check bool)
    "owner class takes the bearer" true
    (Result.is_ok
       (Result.bind
          (admit_double (Some Auth.Machine_bearer) "/api/sessions" [])
          (Auth.guard Auth.Owner)))

let test_session_list_unavailable () =
  let token =
    Master_token.session_token_issue (master ()) ~name:"alpha"
      ~nonce:"0123456789abcdef0123456789abcdef"
  in
  match
    admit_double None "/api/board/@self"
      [ ("Authorization", "MeshSession " ^ token) ]
  with
  | Error Refusal.Service_unavailable -> ()
  | Ok _ | Error _ -> Alcotest.fail "an unreadable session list must refuse"

let test_session_list_refused () =
  let token =
    Master_token.session_token_issue (master ()) ~name:"alpha"
      ~nonce:"0123456789abcdef0123456789abcdef"
  in
  let admit list =
    admit_double None ~list "/api/board/@self"
      [ ("Authorization", "MeshSession " ^ token) ]
  in
  (match admit (fun () -> Error (`Refused "no list")) with
  | Error (Refusal.Host_refused "no list") -> ()
  | Ok _ | Error _ -> Alcotest.fail "a refused list is the host's 400");
  match admit (fun () -> Error `Failed) with
  | Error Refusal.Internal_error -> ()
  | Ok _ | Error _ -> Alcotest.fail "a list sessionauth cannot read is a 500"

(* ---------------------------------------------------------------- registry *)

let target_of text =
  match Request_target.parse text with
  | Ok t -> t
  | Error `Bad_target -> Alcotest.failf "target %S refused" text


let python_routes () =
  let ic = open_in_bin "python-routes.txt" in
  let rec read acc =
    match input_line ic with
    | line -> read (String.split_on_char ' ' line :: acc)
    | exception End_of_file ->
        close_in ic;
        List.rev acc
  in
  read []

(* The registry's routes server.py never had: an explicit, closed exception to
   the parity below, a bridge while server.py still exists (the parity test
   goes with it). Each is a cookie-only (owner_browser) native route of
   mesh-web: the operator's side of the local session extension
   (docs/local-extension.md) and the owner's forge watch decisions
   (docs/sessions-api.md). A route added here must be added to
   Route_registry.native_only as well, and the other way round. *)
let native_only_routes =
  [
    "GET /ws/control/events";
    "POST /api/session-actions/operator/restart";
    "GET /api/session-artifacts";
    "POST /api/session-artifacts/@self/notes";
    "POST /api/session-project-tools/v1";
    "GET /api/local-clients";
    "POST /api/local-clients/pairing";
    "POST /api/local-clients/grant";
    "POST /api/local-clients/unpair";
    "POST /api/forge-watch/requests/{id}/decision";
    "POST /api/forge-watch/grants/{id}/revoke";
    "POST /api/forge-watch/grants/{id}/resume";
    "GET /api/forge-watch/credentials";
    "POST /api/forge-watch/credentials/renew";
    "GET /api/forge-watch/configuration";
    "POST /api/forge-watch/accounts";
    "POST /api/forge-watch/credentials/replace";
    "POST /api/forge-watch/accounts/default";
    "POST /api/forge-watch/accounts/policy";
    "POST /api/forge-watch/projects/account";
    "GET /api/workspaces";
    "POST /api/workspaces";
  ]

let test_native_only_exception () =
  let ids = List.map (fun (Route.Route r) -> Route.id r) Route_registry.native_only in
  Alcotest.(check (list string)) "native_only = the exception list" native_only_routes ids;
  let theirs =
    List.map (function m :: p :: _ -> m ^ " " ^ p | _ -> "") (python_routes ())
  in
  List.iter
    (fun (Route.Route r) ->
      let id = Route.id r in
      Alcotest.(check bool) (id ^ " is in the registry") true
        (List.exists (fun (Route.Route q) -> Route.id q = id) Route_registry.all);
      Alcotest.(check bool) (id ^ " is not server.py's") false (List.mem id theirs);
      let auth =
        if id = "GET /ws/control/events" then "owner"
        else if id = "POST /api/session-artifacts/@self/notes" then "session_token_only"
        else "owner_browser"
      in
      Alcotest.(check string) (id ^ " admission") auth
        (Auth.class_name (Route.auth r)))
    Route_registry.native_only

let test_registry_matches_server_py () =
  let ours =
    List.filter_map
      (fun (Route.Route r) ->
        if List.mem (Route.id r) native_only_routes then None
        else
        match Route.pattern r with
        | Route.Parts [ Literal "/api/pins" ] -> None (* native-only *)
        | Route.Parts _
          when List.mem
                 (Route.pattern_text (Route.pattern r))
                 ("/api/forge-watch/@self" :: "/api/session-info"
                   :: Route_registry.static_public_files) ->
            None
        | Route.Parts _ | Route.Static_prefix _ ->
            let meth =
              match Route.pattern r with
              | Route.Static_prefix _ -> "STATIC"
              | Route.Parts _ -> Http_method.to_string (Route.meth r)
            in
            Some
              (String.concat " "
                 [
                   meth;
                   Route.pattern_text (Route.pattern r);
                   Auth.class_name (Route.auth r);
                   (if Route.head r then "head" else "nohead");
                 ]))
      Route_registry.all
  in
  let theirs = List.map (String.concat " ") (python_routes ()) in
  Alcotest.(check int) "127 routes in server.py" 127 (List.length theirs);
  Alcotest.(check (list string))
    "registry = server.py's routes, in order, with their class" theirs ours

(* The class derived from server.py's handlers (python-routes.txt: auth_mw's
   class, owner_browser where the handler requires the cookie, through helpers
   too) is a floor: the registry may only be stricter. *)
let test_registry_not_weaker () =
  let rank = function
    | "owner" -> 0
    | "owner_browser" -> 1
    | other -> Alcotest.failf "no rank for %s" other
  in
  List.iter
    (function
      | [ meth; path; derived; _head ] -> (
          let registry =
            List.find_map
              (fun (Route.Route r) ->
                let m =
                  match Route.pattern r with
                  | Route.Static_prefix _ -> "STATIC"
                  | Route.Parts _ -> Http_method.to_string (Route.meth r)
                in
                if m = meth && Route.pattern_text (Route.pattern r) = path then
                  Some (Auth.class_name (Route.auth r))
                else None)
              Route_registry.all
          in
          match registry with
          | None -> Alcotest.failf "%s %s is not in the registry" meth path
          | Some ours when ours = derived -> ()
          | Some ours -> (
              match (derived, ours) with
              | ("owner" | "owner_browser"), ("owner" | "owner_browser")
                when rank ours >= rank derived ->
                  ()
              | _ ->
                  Alcotest.failf "%s %s: registry %s, server.py %s" meth path
                    ours derived))
      | _ -> Alcotest.fail "row")
    (python_routes ())

let sample_path pattern =
  match pattern with
  | Route.Static_prefix p -> p ^ "/app.js"
  | Route.Parts parts ->
      String.concat ""
        (List.map
           (function
             | Route.Literal s -> s
             | Route.Variable _ -> "x1"
             | Route.Rest_any | Route.Rest_nonempty -> "a/b")
           parts)

(* Every route's class is the one admission gives its paths: the registry and
   auth_mw's path rules cannot disagree. *)
let test_registry_agrees_with_admission () =
  List.iter
    (fun (Route.Route r) ->
      let path = sample_path (Route.pattern r) in
      let meth = Route.meth r in
      let expected =
        if List.mem path Auth.public_paths then [ "public" ]
        else if
          String.starts_with ~prefix:"/view/" path
          || String.starts_with ~prefix:"/viewlib/" path
        then [ "signed_link" ]
        else if
          List.exists
            (fun (m, p) -> Http_method.equal m meth && p = path)
            Auth.session_token_only_routes
        then [ "session_token_only" ]
        else if
          List.exists
            (fun (m, p) -> Http_method.equal m meth && p = path)
            Auth.session_token_routes
        then [ "owner_or_session_token" ]
        else [ "owner"; "owner_browser" ]
      in
      let name = Auth.class_name (Route.auth r) in
      if not (List.mem name expected) then
        Alcotest.failf "%s: class %s, admission says %s" (Route.id r) name
          (String.concat "|" expected);
      (* and the route is the one lookup finds for its own sample path *)
      match Route_registry.lookup meth (target_of path) with
      | Route_registry.Found _ ->
          (* the route itself, or one registered earlier that shadows the
             sample path (a literal before a variable) *)
          ()
      | Route_registry.Wrong_method _ | Route_registry.No_route ->
          Alcotest.failf "%s not found for %s" (Route.id r) path)
    Route_registry.all;
  List.iter
    (fun p ->
      Alcotest.(check bool)
        (p ^ " is a public route") true
        (match Route_registry.lookup Http_method.Get (target_of p) with
        | Route_registry.Found (Route.Route r) ->
            Auth.class_name (Route.auth r) = "public"
        | Route_registry.Wrong_method _ | Route_registry.No_route -> false))
    Auth.public_paths

let test_lookup_order_and_head () =
  let id meth path =
    match Route_registry.lookup meth (target_of path) with
    | Route_registry.Found (Route.Route r) -> Route.id r
    | Route_registry.Wrong_method ms ->
        "405 " ^ String.concat "," (List.map Http_method.to_string ms)
    | Route_registry.No_route -> "404"
  in
  Alcotest.(check string)
    "@self before {name}" "GET /api/board/@self"
    (id Http_method.Get "/api/board/@self");
  Alcotest.(check string)
    "HEAD on a GET route" "GET /api/board/@self"
    (id Http_method.Head "/api/board/@self");
  Alcotest.(check string)
    "board by name" "GET /api/board/{name}"
    (id Http_method.Get "/api/board/alpha");
  Alcotest.(check bool)
    "pi-wakes refuses HEAD" true
    (String.starts_with ~prefix:"405"
       (id Http_method.Head "/api/agent-mail/@self/pi-wakes"));
  Alcotest.(check string) "unknown" "404" (id Http_method.Get "/nothing");
  Alcotest.(check string)
    "static" "GET /static"
    (id Http_method.Get "/static/app.js");
  List.iter
    (fun p ->
      Alcotest.(check string) ("dot segment under /static: " ^ p) "404"
        (id Http_method.Get p))
    [ "/static/.."; "/static/../x"; "/static/./app.js"; "/static/a/../app.js";
      "/static/."; "/static/a/.." ];
  Alcotest.(check string)
    "view tail may be empty" "GET /view/{tail:.*}"
    (id Http_method.Get "/view/");
  Alcotest.(check string)
    "viewlib monaco needs a tail" "GET /viewlib/{name}"
    (id Http_method.Get "/viewlib/monaco")

(* ---------------------------------------------------------------- dispatch *)

let bearer_evidence = Some Auth.Machine_bearer

let test_dispatch () =
  let bind_all =
    List.map
      (fun (Route.Route r) -> Dispatch.Bind (r, fun _ -> Route.id r))
      Route_registry.all
  in
  let table =
    match Dispatch.table bind_all with
    | Ok t -> t
    | Error _ -> Alcotest.fail "complete table"
  in
  (match Dispatch.table (List.tl bind_all) with
  | Error (`Unbound [ _ ]) -> ()
  | Ok _ | Error _ -> Alcotest.fail "a missing binding must refuse the table");
  (match Dispatch.table (List.hd bind_all :: bind_all) with
  | Error (`Bound_twice [ _ ]) -> ()
  | Ok _ | Error _ -> Alcotest.fail "a duplicate binding must refuse the table");
  let run evidence ?meth target headers =
    Result.bind
      (admit_double evidence ?meth target headers)
      (Dispatch.dispatch table)
  in
  (* A route built outside the registry with the id of a registry route but a
     weaker class: the table must refuse it, never guard with its class. *)
  let forged =
    Route.make Http_method.Get ~head:true
      (Route.Parts [ Route.Literal "/api/config" ])
      Auth.Owner
  in
  let with_forged =
    List.map
      (fun (Dispatch.Bind (r, _) as b) ->
        if Route.id r = "GET /api/config" then
          Dispatch.Bind (forged, fun _ -> "forged")
        else b)
      bind_all
  in
  (match Dispatch.table with_forged with
  | Error (`Not_registry_route [ "GET /api/config" ]) -> ()
  | Ok forged_table ->
      let reached =
        Result.bind
          (admit_double bearer_evidence "/api/config" [])
          (Dispatch.dispatch forged_table)
      in
      Alcotest.failf "a forged route was accepted (bearer on /api/config: %s)"
        (match reached with Ok r -> r | Error _ -> "refused")
  | Error _ -> Alcotest.fail "a forged route must be refused by name");
  let bearer = Some Auth.Machine_bearer in
  let control = "/ws/control/events" in
  Alcotest.(check bool) "owner control events" true
    (run (Some (Auth.Browser_session { authorization_header = false })) control [] =
       Ok ("GET " ^ control));
  let agent_token = Master_token.session_token_issue (master ()) ~name:"alpha"
      ~nonce:"0123456789abcdef0123456789abcdef" in
  Alcotest.(check bool) "agent credential cannot subscribe" true
    (run None control [ ("Authorization", "MeshSession " ^ agent_token) ] = Error Refusal.Unauthorized);
  Alcotest.(check bool) "control needs owner" true
    (run None control [] = Error Refusal.Unauthorized);
  Alcotest.(check bool)
    "owner route" true
    (run bearer "/api/sessions" [] = Ok "GET /api/sessions");
  Alcotest.(check bool)
    "owner_browser route refuses a bearer" true
    (run bearer "/api/config" [] = Error Refusal.Unauthorized);
  Alcotest.(check bool)
    "the update notes refuse a bearer (_require_owner_cookie in _update_notes)"
    true
    (run bearer "/api/update/notes" [] = Error Refusal.Unauthorized);
  Alcotest.(check bool)
    "404 after admission" true
    (run bearer "/api/nothing" [] = Error Refusal.Not_found);
  Alcotest.(check bool)
    "401 before routing" true
    (run None "/api/nothing" [] = Error Refusal.Unauthorized);
  Alcotest.(check bool)
    "405" true
    (match run bearer ~meth:Http_method.Delete "/api/sessions" [] with
    | Error (Refusal.Method_not_allowed _) -> true
    | Ok _ | Error _ -> false);
  Alcotest.(check bool)
    "public page for anyone" true
    (run None "/login" [] = Ok "GET /login")

(* A handler typed for the owner cannot be bound to an agent route; this does
   not compile (kept as documentation, checked by the type checker when
   uncommented):
   let _ = Dispatch.Bind (Route_registry.get_api_board_self, fun (_ : Auth.owner Auth.request) -> ()) *)

(* ---------------------------------------------------- Python's own sets *)

let test_sets_match_python () =
  let sort l = List.sort compare l in
  let native_only = [ ("POST", "/api/forge-watch/@self"); ("POST", "/api/session-artifacts/@self/notes") ] in
  let pair = function [ m; p ] -> (m, p) | _ -> Alcotest.fail "row" in
  let show routes =
    List.map (fun (m, p) -> (Http_method.to_string m, p)) routes
  in
  Alcotest.(check (list string))
    "PUBLIC"
    (sort (List.map (function [ p ] -> p | _ -> Alcotest.fail "row") (rows "public_path")))
    (sort Auth.public_paths);
  Alcotest.(check (list (pair string string)))
    "sessionauth.ROUTES"
    (sort (native_only @ List.map pair (rows "session_route")))
    (sort (show Auth.session_token_routes));
  Alcotest.(check (list (pair string string)))
    "sessionauth.TOKEN_ONLY_ROUTES"
    (sort (native_only @ List.map pair (rows "token_only_route")))
    (sort (show Auth.session_token_only_routes))

(* The real _require_owner_cookie against the Owner_browser class. *)
let test_owner_browser_vectors () =
  let owner, _ = legacy_owner ~generation_text:"3\n" in
  let config =
    { Auth.session_key = master (); proxy_trust = Origin.Keep_host_proxies_only }
  in
  List.iter
    (function
      | [ flat; expected ] ->
          let headers =
            if flat = "" then []
            else
              String.split_on_char '\x1e' flat
              |> List.map (fun pair ->
                  let i = String.index pair '\x1f' in
                  (String.sub pair 0 i, String.sub pair (i + 1) (String.length pair - i - 1)))
          in
          let request = view "/api/config" (("Host", "h") :: headers) in
          let got =
            Result.bind
              (Admit.decide config owner ~list_sessions:(fun () -> Ok []) request)
              (Auth.guard Auth.Owner_browser)
          in
          Alcotest.(check string) flat expected
            (match got with
            | Ok _ -> "ok"
            | Error Refusal.Unauthorized -> "401"
            | Error _ -> "other")
      | _ -> Alcotest.fail "row")
    (rows "owner_browser")

(* A lookup's answer in the form the aiohttp vectors use. *)
let rec normalise_tail text =
  match String.index_opt text ':' with
  | Some i when i > 5 && String.sub text (i - 5) 5 = "{tail" -> (
      match String.index_from_opt text i '}' with
      | Some j ->
          normalise_tail
            (String.sub text 0 i ^ String.sub text j (String.length text - j))
      | None -> text)
  | Some _ | None -> text

let resolution = function
  | Route_registry.Found (Route.Route r) ->
      let text = Route.pattern_text (Route.pattern r) in
      let text =
        if List.mem text Route_registry.static_public_files then "/static"
        else text
      in
      Http_method.to_string (Route.meth r) ^ " " ^ normalise_tail text
  | Route_registry.Wrong_method ms ->
      "405 "
      ^ String.concat "," (List.sort compare (List.map Http_method.to_string ms))
  | Route_registry.No_route -> "404"

let method_of text =
  match Http_method.of_string text with
  | Ok m -> m
  | Error `Bad_method -> Alcotest.fail text

let lookup = Route_registry.lookup

(* aiohttp's resolver over the same 127 routes: the route the guard takes the
   class of, and 404/405. *)
let test_lookup_matches_aiohttp () =
  List.iter
    (function
      | [ meth; path; expected ] ->
          let meth = method_of meth in
          Alcotest.(check string)
            (Http_method.to_string meth ^ " " ^ path)
            expected
            (resolution (lookup meth (target_of path)))
      | _ -> Alcotest.fail "row")
    (rows "route")

(* The same resolver on raw request lines whose targets hold %2F, %25 or dot
   segments: aiohttp matches the path with %2F and %25 still encoded
   (path_safe), so an encoded slash never stands for a slash of the pattern's
   fixed text. Two divergences are allowed, both stricter (a 404 where aiohttp
   finds a route): an encoded slash inside a variable, and a dot segment under
   /static. *)
let test_raw_targets_match_aiohttp () =
  let agree = ref 0 and in_variable = ref 0 and static_dots = ref 0 in
  (* The target with each encoded slash replaced by a byte a variable takes:
     if the registry then agrees with aiohttp, the divergence came only from
     encoded slashes inside variables (fixed text never holds '_'). *)
  let without_encoded_slashes t =
    let b = Buffer.create (String.length t) in
    let n = String.length t in
    let rec go i =
      if i < n then
        if
          i + 3 <= n
          && String.lowercase_ascii (String.sub t i 3) = "%2f"
        then (
          Buffer.add_char b '_';
          go (i + 3))
        else (
          Buffer.add_char b t.[i];
          go (i + 1))
    in
    go 0;
    Buffer.contents b
  in
  (* The allowed divergence is for a [Route.Variable] only: a tail may hold an
     encoded slash, so a 404 there is a regression, not a stricter choice. Every
     segment with an encoded slash must lie before the rest part of the route
     that the substituted target resolves to (a static prefix never excuses). *)
  let encoded_slash_only_in_variables raw resolved =
    let resolved =
      match resolved with
      | Route_registry.Wrong_method (m :: _) -> lookup m (target_of (without_encoded_slashes raw))
      | other -> other
    in
    match resolved with
    | Route_registry.Found (Route.Route r) -> (
        match Route.pattern r with
        | Route.Static_prefix _ -> false
        | Route.Parts parts ->
            let slashes s =
              String.fold_left (fun n c -> if c = '/' then n + 1 else n) 0 s
            in
            let rest_segment =
              let rec go n = function
                | [] -> max_int
                | Route.Literal l :: tl -> go (n + slashes l) tl
                | Route.Variable _ :: tl -> go n tl
                | (Route.Rest_any | Route.Rest_nonempty) :: _ -> n
              in
              go 0 parts
            in
            let path = List.hd (String.split_on_char '?' raw) in
            List.for_all Fun.id
              (List.mapi
                 (fun j seg ->
                   without_encoded_slashes seg = seg || j < rest_segment)
                 (String.split_on_char '/' path)))
    | Route_registry.Wrong_method _ | Route_registry.No_route -> false
  in
  let dot_segment path =
    List.exists (fun s -> s = "." || s = "..") (String.split_on_char '/' path)
  in
  List.iter
    (function
      | [ meth; raw; expected ] ->
          let meth = method_of meth in
          let target = target_of raw in
          let got = resolution (lookup meth target) in
          if got = expected then incr agree
          else if
            got = "404"
            && without_encoded_slashes raw <> raw
            && (let resolved =
                  lookup meth (target_of (without_encoded_slashes raw))
                in
                resolution resolved = expected
                && encoded_slash_only_in_variables raw resolved)
          then incr in_variable
          else if
            got = "404" && expected = "GET /static"
            && dot_segment (Request_target.path target)
          then incr static_dots
          else
            Alcotest.failf "%s %s: aiohttp %s, registry %s"
              (Http_method.to_string meth) raw expected got
      | _ -> Alcotest.fail "row")
    (rows "route_raw");
  Alcotest.(check int)
    "1284 raw targets resolved by aiohttp" 1284
    (!agree + !in_variable + !static_dots);
  Printf.printf
    "raw targets: %d agree with aiohttp\n\
    \  stricter (encoded slash in a variable): %d\n\
    \  stricter (dot segment under /static): %d\n"
    !agree !in_variable !static_dots

(* Route.variable: the decoded value of a named variable of a matching target *)
let test_route_variable () =
  let route = Route_registry.post_api_agent_mail_consent_request_id_decision in
  let variable target =
    match Request_target.parse target with
    | Ok t -> Route.variable route "request_id" t
    | Error _ -> Alcotest.fail ("unparsed target " ^ target)
  in
  let check name expected target =
    Alcotest.(check (option string)) name expected (variable target)
  in
  check "plain" (Some "abc123") "/api/agent-mail/consent/abc123/decision";
  check "decoded" (Some "abc") "/api/agent-mail/consent/a%62c/decision";
  check "escaped percent" (Some "a%2Fb") "/api/agent-mail/consent/a%252Fb/decision";
  check "with a query" (Some "abc") "/api/agent-mail/consent/abc/decision?x=1";
  check "encoded slash: no match" None "/api/agent-mail/consent/a%2Fb/decision";
  check "empty: no match" None "/api/agent-mail/consent//decision";
  check "other path" None "/api/agent-mail/consent/abc/revoke";
  Alcotest.(check (option string)) "unknown variable" None
    (Result.to_option (Request_target.parse "/api/agent-mail/consent/abc/decision")
    |> Fun.flip Option.bind (Route.variable route "id"))

let () =
  Random.self_init ();
  Alcotest.run "server_auth"
    [
      ( "python vectors",
        [
          Alcotest.test_case "cookie values" `Quick test_cookie_values;
          Alcotest.test_case "generation parse" `Quick test_generation_parse;
          Alcotest.test_case "session tokens" `Quick test_session_tokens;
          Alcotest.test_case "secret_matches" `Quick test_secret_matches;
          Alcotest.test_case "view capabilities" `Quick test_view_capabilities;
          Alcotest.test_case "cookie header fuzz" `Quick test_cookie_header_fuzz;
          Alcotest.test_case "PUBLIC and session route sets" `Quick test_sets_match_python;
          Alcotest.test_case "_require_owner_cookie" `Quick test_owner_browser_vectors;
          Alcotest.test_case "aiohttp route resolution" `Quick test_lookup_matches_aiohttp;
          Alcotest.test_case "aiohttp resolution of raw targets" `Quick
            test_raw_targets_match_aiohttp;
          Alcotest.test_case "auth_mw admission" `Quick
            test_admission_differential;
        ] );
      ( "owner",
        [
          Alcotest.test_case "logout-all" `Quick test_logout_all_revokes;
          Alcotest.test_case "owner_browser class" `Quick
            test_owner_browser_class;
          Alcotest.test_case "session list unavailable" `Quick
            test_session_list_unavailable;
          Alcotest.test_case "session list refused" `Quick
            test_session_list_refused;
          Alcotest.test_case "logout-all during a generation read" `Quick
            test_generation_race;
        ] );
      ( "registry",
        [
          Alcotest.test_case "matches server.py" `Quick
            test_registry_matches_server_py;
          Alcotest.test_case "native-only exception list" `Quick
            test_native_only_exception;
          Alcotest.test_case "never weaker than server.py" `Quick
            test_registry_not_weaker;
          Alcotest.test_case "agrees with admission" `Quick
            test_registry_agrees_with_admission;
          Alcotest.test_case "lookup" `Quick test_lookup_order_and_head;
          Alcotest.test_case "dispatch" `Quick test_dispatch;
          Alcotest.test_case "path variables" `Quick test_route_variable;
        ] );
    ]
