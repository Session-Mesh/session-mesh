open Yojson.Safe
open G5_vectors

let ran_of case =
  match Util.member "ran" case with
  | `List [ `Int code; `String out ] -> Some (code, out)
  | _ -> None

(* ---- envelope ---- *)
let envelope () =
  List.iteri
    (fun i (c, e) ->
      let got =
        match
          G5_accounts_route.check_named (str "op" c) ~exit_code:(int_of "exit" c) (str "out" c)
        with
        | None -> `Null
        | Some (`Assoc r) ->
            `List [ List.assoc "http_status" r; List.assoc "ok" r ]
        | Some _ -> `Null
      in
      expect ~name:"envelope" ~case:i got e)
    (load "envelope.json")

(* ---- the account routes ---- *)
let accounts () =
  List.iteri
    (fun i (c, e) ->
      let r = Util.member "request" c in
      let origin = str_opt "origin" r in
      let op = Option.get (G5_accounts_route.Op.of_path (str "op" c)) in
      let body = str "body" r in
      let body = if String.length body > 16385 then String.sub body 0 16385 else body in
      let request =
        { G5_accounts_route.meth = (if str "method" r = "POST" then Post else Get);
          has_authorization = Util.member "authorization" r <> `Null;
          has_owner_cookie = bool_d "cookie" true r;
          origin_ok =
            (match origin with
            | None | Some "" -> true
            | Some o -> String.lowercase_ascii o = "http://h.test");
          sec_fetch_site = str_opt "sec_fetch_site" r;
          has_query = bool_d "query" false r;
          content_type = str_opt "content_type" r;
          body;
          op }
      in
      let seen = ref [] in
      let pending = ref (int_of "pending" c) in
      let env =
        { G5_accounts_route.run =
            (fun inv ->
              seen :=
                `List
                  [ `String
                      (match inv with
                      | G5_accounts_route.Invocation.Accounts _ -> "accounts"
                      | _ -> "other");
                    `String (G5_accounts_route.Invocation.operation inv);
                    `String (G5_accounts_route.Invocation.stdin inv) ]
                :: !seen;
              ran_of c);
          qualify = (if bool_d "qualify" false c then Some List.rev else None);
          pending }
      in
      let reply = G5_accounts_route.handle env request in
      let got =
        `Assoc
          [ ("reply", norm_reply reply); ("pending", `Int !pending); ("ran", `List (List.rev !seen)) ]
      in
      expect ~name:"accounts" ~case:i got e)
    (load "accounts.json")

(* ---- managed launch and provision capabilities ---- *)
let managed () =
  List.iteri
    (fun i (c, e) ->
      let pending = ref (int_of "pending" c) in
      let run _ = ran_of c in
      let got =
        match str "kind" c with
        | "capabilities" ->
            let r = G5_accounts_route.provision_capabilities ~pending ~run in
            `Assoc
              [ ("backends", `List (List.map (fun s -> `String s) r.backends));
                ("profiles", `List r.profiles) ]
        | _ -> (
            match G5_accounts_route.Invocation.managed_ref (Util.member "ref" c) with
            | None -> `Assoc [ ("refused", `String G5_accounts_route.managed_profile_refused) ]
            | Some reference -> (
                match G5_accounts_route.managed_launch_context ~pending ~run reference with
                | Error `Refused ->
                    `Assoc [ ("refused", `String G5_accounts_route.managed_profile_refused) ]
                | Ok m ->
                    let folder (f : G5_ids.Folder.t) = `String (f :> string) in
                    `Assoc
                      [ ( "ok",
                          `Assoc
                            [ ("backend", `String "codex");
                              ("id", `String (reference.id :> string));
                              ("context_revision", `String (reference.context_revision :> string));
                              ("roots", `Assoc (List.map (fun (k, f) -> (k, folder f)) m.roots));
                              ("executable", folder m.executable);
                              ("env", `Assoc (List.map (fun (k, v) -> (k, `String v)) m.env));
                              ("unset", `List (List.map (fun s -> `String s) m.unset)) ] ) ]))
      in
      expect ~name:"managed" ~case:i got e)
    (load "managed.json")

let () =
  envelope ();
  accounts ();
  managed ();
  finish "g5 vectors"
