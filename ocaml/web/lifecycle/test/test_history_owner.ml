(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* History_owner.live_of_listing: live_where's choice in one listing round (server.py: the mesh rows then the
   external terminals, agent.session_id and agent.type equal, min(found, key=_guessed_identity)). *)

let row ?(kind = "mesh") ?host ?source ~id ~agent ~sid () =
  `Assoc
    ([ ("id", `String id); ("kind", `String kind) ]
    @ (match host with Some h -> [ ("host", `String h) ] | None -> [])
    @ [
        ( "agent",
          `Assoc
            ([ ("type", `String agent); ("session_id", `String sid) ]
            @ match source with Some s -> [ ("identity_source", `String s) ] | None -> []) );
      ])

let listing ?(external_ = []) rows = { Front_state.rows; top = [ ("external", `List external_) ]; listed = true }

let id = function
  | Some (`Assoc fields) -> ( match List.assoc_opt "id" fields with Some (`String s) -> s | _ -> "?")
  | Some _ -> "?"
  | None -> "none"

let check name expected l ~agent ~sid =
  Alcotest.(check string) name expected (id (History_owner.live_of_listing l ~agent ~sid))

let choice () =
  let sid = "0a1b2c3d-1111-2222-3333-44445555aaaa" in
  check "nothing listed" "none" (listing []) ~agent:"claude" ~sid;
  check "a mesh session" "s1" (listing [ row ~id:"s1" ~agent:"claude" ~sid () ]) ~agent:"claude" ~sid;
  check "another agent type holds the id" "none" (listing [ row ~id:"s1" ~agent:"codex" ~sid () ]) ~agent:"claude" ~sid;
  check "another id" "none" (listing [ row ~id:"s1" ~agent:"claude" ~sid:"other" () ]) ~agent:"claude" ~sid;
  check "a terminal outside the mesh" "t42"
    (listing ~external_:[ row ~kind:"external" ~host:"tty" ~id:"t42" ~agent:"claude" ~sid () ] [])
    ~agent:"claude" ~sid;
  check "a reported identity before a guessed one" "s2"
    (listing [ row ~id:"s1" ~source:"history_cwd" ~agent:"claude" ~sid (); row ~id:"s2" ~source:"hook" ~agent:"claude" ~sid () ])
    ~agent:"claude" ~sid;
  check "a reported external identity before a guessed mesh one" "t7"
    (listing
       ~external_:[ row ~kind:"external" ~id:"t7" ~agent:"claude" ~sid () ]
       [ row ~id:"s1" ~source:"history_cwd" ~agent:"claude" ~sid () ])
    ~agent:"claude" ~sid;
  check "the first guessed one when all are guessed" "s1"
    (listing
       [ row ~id:"s1" ~source:"history_cwd" ~agent:"claude" ~sid (); row ~id:"s2" ~source:"history_cwd" ~agent:"claude" ~sid () ])
    ~agent:"claude" ~sid;
  check "the mesh rows first" "s1"
    (listing ~external_:[ row ~kind:"external" ~id:"t1" ~agent:"claude" ~sid () ] [ row ~id:"s1" ~agent:"claude" ~sid () ])
    ~agent:"claude" ~sid;
  check "a row without an agent" "none" (listing [ `Assoc [ ("id", `String "s1"); ("agent", `Null) ] ]) ~agent:"claude" ~sid

let () = Alcotest.run "history_owner" [ ("live_where", [ Alcotest.test_case "the session chosen" `Quick choice ]) ]
