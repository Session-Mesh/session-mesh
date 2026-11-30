(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* What the vectors cannot carry: Secure cookies (the mocked requests are
   plain HTTP), the shapes of the alias answer, and the accounts the types
   refuse to build. *)

let failures = ref 0

let check name cond =
  if not cond then (
    incr failures;
    prerr_endline ("FAILED: " ^ name))

let tree s = Option.get (G5_json.decode s)

let elevation () =
  let el = G5_config_route.Elevation.create () in
  let binding = G5_config_route.Binding.of_cookie_value "owner" in
  let owner =
    Result.get_ok
      (G5_config_route.Owner.admit ~has_authorization:false ~has_cookie:true)
  in
  let reply =
    G5_config_route.Elevation.elevate el owner ~now:10. ~binding ~secret:"s"
      ~new_nonce:(fun () -> "n1")
      ~https:true
      ~body:[ ("token", `String "s") ]
  in
  check "elevate 200" (reply.status = 200);
  (match reply.cookie with
  | Some (Set c) ->
      check "secure on https"
        (c.secure && c.http_only && c.same_site_strict && c.path = "/api/config")
  | _ -> check "cookie set" false);
  let left now b =
    G5_config_route.Elevation.seconds_left el ~now ~binding:b
      ~cookie:(Some "n1")
  in
  check "600 left at grant" (left 10. binding = 600);
  check "ceil" (left 609.5 binding = 1);
  check "expired at the instant" (left 610. binding = 0);
  check "dropped once expired" (left 11. binding = 0);
  check "owner and agent refused"
    (Result.is_error
       (G5_config_route.Owner.admit ~has_authorization:true ~has_cookie:true)
    && Result.is_error
         (G5_config_route.Owner.admit ~has_authorization:false ~has_cookie:false)
    )

let binding () =
  let el = G5_config_route.Elevation.create () in
  let a = G5_config_route.Binding.of_cookie_value "a" in
  let b = G5_config_route.Binding.of_cookie_value "b" in
  let owner =
    Result.get_ok
      (G5_config_route.Owner.admit ~has_authorization:false ~has_cookie:true)
  in
  ignore
    (G5_config_route.Elevation.elevate el owner ~now:0. ~binding:a ~secret:"s"
       ~new_nonce:(fun () -> "n")
       ~https:false
       ~body:[ ("token", `String "s") ]);
  check "another owner cookie ends it"
    (G5_config_route.Elevation.seconds_left el ~now:1. ~binding:b
       ~cookie:(Some "n")
    = 0);
  check "require refuses"
    (Result.is_error
       (G5_config_route.Elevation.require el ~now:1. ~binding:b
          ~cookie:(Some "n")));
  check "require admits"
    (Result.is_ok
       (G5_config_route.Elevation.require el ~now:1. ~binding:a
          ~cookie:(Some "n")))

let aliases () =
  let answer =
    tree
      {|{"accounts":[{"id":"work","label":"Work","claude_config_dir":"/h/c"}],
         "protected_roots":["/h/c","/h/p"],
         "launch_profiles":[]}|}
  in
  (match G5_aliases.declared_of_answer ~native:true answer with
  | Error m -> check ("declared " ^ m) false
  | Ok d ->
      check "declared counts"
        (List.length d.accounts = 1 && List.length d.protected_roots = 2));
  check "native needs roots"
    (G5_aliases.declared_of_answer ~native:true (tree {|{"accounts":[]}|})
    = Error "missing native protected roots");
  check "native needs inventory"
    (G5_aliases.declared_of_answer ~native:true
       (tree {|{"accounts":[],"protected_roots":[]}|})
    = Error "missing native launch inventory");
  check "legacy accepts none"
    (Result.is_ok
       (G5_aliases.declared_of_answer ~native:false (tree {|{"accounts":[]}|})));
  check "bad root"
    (G5_aliases.declared_of_answer ~native:false
       (tree {|{"protected_roots":["rel"]}|})
    = Error "unexpected protected roots");
  check "stored list"
    (G5_aliases.parse_stored_protected (tree {|["/a","rel",5,"/b"]|})
     = [ "/a"; "/b" ]
    && G5_aliases.parse_stored_protected (tree {|{"a":1}|}) = [])

let ids () =
  check "default is not a profile" (G5_ids.Profile_id.of_string "default" = None);
  check "default is an account id"
    (G5_ids.Account_id.of_string "default" <> None);
  check "digest is lowercase hex"
    (G5_ids.Digest.of_string (String.make 64 'A') = None);
  check "folder is absolute"
    (G5_ids.Folder.of_string "a/b" = None && G5_ids.Folder.of_string "/" = None);
  check "quote"
    (G5_http.shlex_quote "it's" = "'it'\"'\"'s'"
    && G5_http.shlex_quote "" = "''")

let json () =
  check "duplicates refused" (G5_json.decode_unique {|{"a":1,"a":2}|} = None);
  check "nested duplicates refused"
    (G5_json.decode_unique {|{"a":[{"b":1,"b":2}]}|} = None);
  check "last wins in decode"
    (G5_json.decode {|{"a":1,"a":2}|} = Some (`Assoc [ ("a", `Int 2) ]));
  check "big integers are ints"
    (G5_json.is_nonneg_int (tree "99999999999999999999999"));
  check "floats are not" (not (G5_json.is_int (tree "1.0")));
  check "bools are not" (not (G5_json.is_int (tree "true")));
  check "dumps"
    (G5_json.dumps (tree {|{"é":[1,"x\n"]}|}) = "{\"\\u00e9\": [1, \"x\\n\"]}")

let routes () =
  let open G5_accounts_route in
  let status = function Ok _ -> 0 | Error (r : G5_http.reply) -> r.status in
  check "reset GET refused" (status (route Get "/api/accounts/consent/reset") = 405);
  check "reset POST routed"
    (route Post "/api/accounts/consent/reset" = Ok Op.Consent_reset);
  check "reset other method refused"
    (status (route Other_method "/api/accounts/consent/reset") = 405);
  check "consent GET routed" (route Get "/api/accounts/consent" = Ok Op.Consent_get);
  check "consent POST refused" (status (route Post "/api/accounts/consent") = 405);
  check "unknown path" (status (route Get "/api/accounts/nope") = 404);
  (* the methods of server.py's add_get / add_post registrations *)
  List.iter
    (fun (p, m) ->
      check ("route " ^ p) (Result.is_ok (route m p));
      let other = if m = Get then Post else Get in
      check ("not " ^ p) (status (route other p) = 405))
    [
      ("/api/accounts/profiles", Get);
      ("/api/accounts/profiles/create", Post);
      ("/api/accounts/profiles/provision", Post);
      ("/api/accounts/profiles/provision-inspect", Get);
      ("/api/accounts/profiles/provision-acknowledge", Post);
      ("/api/accounts/profiles/provision-receipts", Get);
      ("/api/accounts/profiles/provision-forget-receipt", Post);
      ("/api/accounts/consent", Get);
      ("/api/accounts/consent/set-global", Post);
      ("/api/accounts/consent/set-pair", Post);
      ("/api/accounts/consent/remove-pair", Post);
      ("/api/accounts/consent/reset", Post);
    ]

let () =
  routes ();
  elevation ();
  binding ();
  aliases ();
  ids ();
  json ();
  if !failures > 0 then exit 1;
  print_endline "units: ok"
