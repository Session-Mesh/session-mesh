(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The conformance examples of docs/local-extension/vectors-v1.jsonl, built
   with the encoders of Lx_protocol. [lx_vectors_gen.exe] prints them; the
   test checks that the committed file is exactly that output. *)

module P = Lx_protocol

let alpha = { P.name = "alpha"; created = 1764950400.25 }
let beta = { P.name = "beta"; created = 1764950460.5 }
let alpha_again = { P.name = "alpha"; created = 1764954000.75 }
let absent = { P.name = "gamma"; created = 1764950500.125 }

let credential =
  let client_id = "lx-example-client-01" in
  let secret = "example-secret-from-the-host" in
  {
    P.client_id;
    secret =
      secret ^ String.make (P.Bounds.secret_length - String.length secret) 'x';
  }

let req n = Some (`Int n)

let client ?req:r request =
  `Assoc
    [ ("from", `String "client"); ("frame", P.encode_request ?req:r request) ]

let raw_client frame = `Assoc [ ("from", `String "client"); ("frame", frame) ]
let server frame = `Assoc [ ("from", `String "server"); ("frame", frame) ]
let reply r value = server (P.encode_reply r value)
let event r value = server (P.encode_event r value)
let failure r code message = server (P.encode_error r code message)

let note from action =
  `Assoc [ ("from", `String from); ("action", `String action) ]

let hello ?(credential = Some credential) ?features ?enabled n =
  [
    client ~req:(`Int n)
      (P.Hello
         { versions = [ 1 ]; client = "example-viewer"; credential; features });
    reply (req n)
      (P.Hello_ok
         { version = 1; paired = Option.is_some credential; features = enabled });
  ]

(* A hello that enables output.admitted; the server ignores a name it does
   not know. *)
let hello_admitted n =
  hello
    ~features:[ P.feature_output_admitted; "example.unknown" ]
    ~enabled:[ P.feature_output_admitted ]
    n

(* A hello that enables input.send and terminal.resize. *)
let hello_writing n =
  hello
    ~features:[ P.feature_input_send; P.feature_terminal_resize ]
    ~enabled:[ P.feature_input_send; P.feature_terminal_resize ]
    n

let admitted n session replay =
  event (req n) (P.Output_admitted { session; replay })

let row ?(rights = [ P.List; P.Output ]) session =
  { P.session; agent = Some "claude"; rights }

let open_ n session replay =
  client ~req:(`Int n) (P.Output_open { session; replay })

let data n seq replay text =
  event (req n) (P.Output_data { seq; replay; data = text })

let no_session = "no such session"

let vector id title ~generated steps =
  `Assoc
    [
      ("id", `String id);
      ("title", `String title);
      ("generated", `List (List.map (fun g -> `String g) generated));
      ("steps", `List steps);
    ]

let vectors =
  [
    vector "hello-list"
      "A paired client lists only the incarnations it was granted: beta is \
       live but absent."
      ~generated:[ "credential"; "sessions[].created" ]
      (note "host" "live sessions: alpha, beta; grants: alpha list+output"
       :: hello 1
      @ [
          client ~req:(`Int 2) P.Sessions_list;
          reply (req 2) (P.Sessions [ row alpha ]);
        ]);
    vector "not-found-forbidden"
      "Output of a list-only session is forbidden; an ungranted live session \
       and an absent one are both not_found, with the same message."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha, beta; grants: alpha list" :: hello 1)
      @ [
          open_ 2 alpha P.Snapshot;
          failure (req 2) P.Forbidden "output is not granted for this session";
          open_ 3 beta P.Snapshot;
          failure (req 3) P.Not_found no_session;
          open_ 4 absent P.No_replay;
          failure (req 4) P.Not_found no_session;
        ]);
    vector "replay-not-granted"
      "History is a right of its own: with list and output but not replay, a \
       snapshot is forbidden."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output" :: hello 1)
      @ [
          open_ 2 alpha P.Snapshot;
          failure (req 2) P.Forbidden "replay is not granted for this session";
        ]);
    vector "input-refused"
      "Writing to or resizing a session is not an operation: unknown_op, and \
       nothing reaches the terminal."
      ~generated:[ "credential"; "session.created" ]
      (hello 1
      @ [
          raw_client
            (Mesh_jsonl_rpc_envelope.request ~req:(`Int 2) "input"
               [
                 ( "session",
                   `Assoc
                     [
                       ("name", `String "alpha");
                       ("created", `Float alpha.created);
                     ] );
                 ("data", `String "bHMK");
               ]);
          failure (req 2) P.Unknown_op "unknown operation \"input\"";
          raw_client
            (Mesh_jsonl_rpc_envelope.request ~req:(`Int 3) "resize"
               [ ("rows", `Int 24); ("cols", `Int 80) ]);
          failure (req 3) P.Unknown_op "unknown operation \"resize\"";
          note "host" "assert: the PTY host received no input and no resize";
        ]);
    vector "malformed-fields"
      "A label with an escape, a session name with a line feed or an escape, \
       and an integer created a float cannot hold exactly are refused with \
       bad_request."
      ~generated:[ "credential" ]
      (hello 1
      @ [
          raw_client
            (Mesh_jsonl_rpc_envelope.request ~req:(`Int 2) "pair.request"
               [ ("label", `String "viewer\027[8m") ]);
          failure (req 2) P.Bad_request
            "pair.request.label must be non-empty printable text of at most 64 \
             bytes";
          raw_client
            (Mesh_jsonl_rpc_envelope.request ~req:(`Int 3) "output.open"
               [
                 ( "session",
                   `Assoc
                     [
                       ("name", `String "alpha\n\027[2J");
                       ("created", `Float alpha.created);
                     ] );
                 ("replay", `String "none");
               ]);
          failure (req 3) P.Bad_request
            "session.name must be a non-empty printable name of at most 256 \
             bytes";
          raw_client
            (Mesh_jsonl_rpc_envelope.request ~req:(`Int 4) "output.open"
               [
                 ( "session",
                   `Assoc
                     [
                       ("name", `String "alpha");
                       ("created", `Int 9007199254740993);
                     ] );
                 ("replay", `String "none");
               ]);
          failure (req 4) P.Bad_request
            "session.created must be a positive number";
        ]);
    vector "stream-cancel"
      "Replay chunks come first, seq has no gap, and a cancelled stream ends \
       before the cancel is answered."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output+replay" :: hello 1)
      @ [
          open_ 2 alpha P.Snapshot;
          data 2 0 true "$ make\r\n";
          data 2 1 false "ok\r\n";
          client ~req:(`Int 3) (P.Cancel { target = `Int 2 });
          reply (req 2) (P.Output_end P.Cancelled);
          reply (req 3) P.Cancel_ok;
        ]);
    vector "revoke-mid-stream"
      "A revocation ends the stream with revoked: no data frame follows it, \
       and the session leaves the listing."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output" :: hello 1)
      @ [
          open_ 2 alpha P.No_replay;
          data 2 0 false "building\r\n";
          note "operator" "revoke alpha for this client";
          failure (req 2) P.Revoked "the grant for this session was revoked";
          client ~req:(`Int 3) P.Sessions_list;
          reply (req 3) (P.Sessions []);
        ]);
    vector "slow-consumer"
      "A client that stops reading loses its stream with slow_consumer, never \
       a truncated frame; it recovers by opening a new stream with a snapshot."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output+replay" :: hello 1)
      @ [
          open_ 2 alpha P.No_replay;
          data 2 0 false "tick 1\r\n";
          note "client"
            "stops reading while more than 1 MiB of output is pending";
          failure (req 2) P.Slow_consumer "the stream was not read fast enough";
          open_ 3 alpha P.Snapshot;
          data 3 0 true "tick 1\r\ntick 2\r\n";
          data 3 1 false "tick 3\r\n";
          client ~req:(`Int 4) (P.Cancel { target = `Int 3 });
          reply (req 3) (P.Output_end P.Cancelled);
          reply (req 4) P.Cancel_ok;
        ]);
    vector "session-end"
      "When the incarnation exits, its stream ends with reason ended and it \
       leaves the listing."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output" :: hello 1)
      @ [
          open_ 2 alpha P.No_replay;
          data 2 0 false "bye\r\n";
          note "host" "alpha exits";
          reply (req 2) (P.Output_end P.Ended);
          client ~req:(`Int 3) P.Sessions_list;
          reply (req 3) (P.Sessions []);
        ]);
    vector "version-mismatch"
      "A frame of a later version, or a hello without version 1, is refused \
       with unsupported_version."
      ~generated:[]
      [
        raw_client
          (`Assoc
             [
               ("v", `Int 2);
               ("req", `Int 1);
               ("op", `String "hello");
               ("versions", `List [ `Int 2 ]);
               ("client", `String "example-viewer");
             ]);
        failure (req 1) P.Unsupported_version "this peer speaks version 1";
        client ~req:(`Int 2)
          (P.Hello
             {
               versions = [ 2; 3 ];
               client = "example-viewer";
               credential = None;
               features = None;
             });
        failure (req 2) P.Unsupported_version "this host speaks version 1";
      ];
    vector "pairing"
      "Pairing: the operator sees the code and approves, refuses, or lets the \
       request expire. The credential is shown once."
      ~generated:[ "pair.pending.code"; "credential" ]
      (hello ~credential:None 1
      @ [
          client ~req:(`Int 2) (P.Pair_request { label = "example viewer" });
          event (req 2) (P.Pair_pending { code = "K7M2QX9P"; expires_in = 120 });
          note "operator" "approves the request showing K7M2QX9P";
          reply (req 2) (P.Paired credential);
          client ~req:(`Int 3) (P.Pair_request { label = "second viewer" });
          event (req 3) (P.Pair_pending { code = "C4HW8RTA"; expires_in = 120 });
          note "operator" "refuses the request showing C4HW8RTA";
          failure (req 3) P.Pair_refused "the operator refused the pairing";
          client ~req:(`Int 4) (P.Pair_request { label = "third viewer" });
          event (req 4) (P.Pair_pending { code = "N5JB3ZEV"; expires_in = 120 });
          note "host" "120 s pass without an answer";
          failure (req 4) P.Pair_expired "the pairing request expired";
        ]);
    vector "restart-credential"
      "After a restart the client reconnects with its credential; a new \
       incarnation of a granted name is not listed and cannot be read."
      ~generated:[ "credential"; "session.created" ]
      (note "host"
         "restart; alpha now runs as a new incarnation; grants: the old alpha"
       :: hello 1
      @ [
          client ~req:(`Int 2) P.Sessions_list;
          reply (req 2) (P.Sessions []);
          open_ 3 alpha_again P.Snapshot;
          failure (req 3) P.Not_found no_session;
        ]);
    vector "admitted-silent"
      "With output.admitted enabled in hello, an admitted stream says so before \
       any data, even while its terminal writes nothing; a cancel then ends it."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output"
       :: hello_admitted 1)
      @ [
          open_ 2 alpha P.No_replay;
          admitted 2 alpha false;
          client ~req:(`Int 3) (P.Cancel { target = `Int 2 });
          reply (req 2) (P.Output_end P.Cancelled);
          reply (req 3) P.Cancel_ok;
        ]);
    vector "admitted-refused"
      "A refused output.open keeps its error frame and is never admitted: a \
       snapshot without replay, an absent session; live output is admitted \
       without the history."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output"
       :: hello_admitted 1)
      @ [
          open_ 2 alpha P.Snapshot;
          failure (req 2) P.Forbidden "replay is not granted for this session";
          open_ 3 absent P.No_replay;
          failure (req 3) P.Not_found no_session;
          open_ 4 alpha P.No_replay;
          admitted 4 alpha false;
          data 4 0 false "ready\r\n";
          client ~req:(`Int 5) (P.Cancel { target = `Int 4 });
          reply (req 4) (P.Output_end P.Cancelled);
          reply (req 5) P.Cancel_ok;
        ]);
    vector "admitted-replay"
      "With the replay right, the admission says the history was granted; the \
       history follows it, then live output."
      ~generated:[ "credential"; "session.created"; "output.data.data" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output+replay"
       :: hello_admitted 1)
      @ [
          open_ 2 alpha P.Snapshot;
          admitted 2 alpha true;
          data 2 0 true "$ make\r\n";
          data 2 1 false "ok\r\n";
          client ~req:(`Int 3) (P.Cancel { target = `Int 2 });
          reply (req 2) (P.Output_end P.Cancelled);
          reply (req 3) P.Cancel_ok;
        ]);
    vector "admitted-cancel-first"
      "A cancel that comes while the PTY host has not answered ends the request \
       with cancelled and no output.admitted; a later open is admitted."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output"
       :: hello_admitted 1)
      @ [
          note "host" "the PTY host stops answering";
          open_ 2 alpha P.No_replay;
          client ~req:(`Int 3) (P.Cancel { target = `Int 2 });
          note "host" "the PTY host answers again";
          reply (req 2) (P.Output_end P.Cancelled);
          reply (req 3) P.Cancel_ok;
          open_ 4 alpha P.No_replay;
          admitted 4 alpha false;
          client ~req:(`Int 5) (P.Cancel { target = `Int 4 });
          reply (req 4) (P.Output_end P.Cancelled);
          reply (req 5) P.Cancel_ok;
        ]);
    vector "write-refused"
      "With the write features on, typing and resizing need rights of their \
       own: output gives neither, an absent session is not_found, and nothing \
       reaches the terminal."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output" :: hello_writing 1)
      @ [
          client ~req:(`Int 2) (P.Input_send { session = alpha; data = "ls\n" });
          failure (req 2) P.Forbidden "input is not granted for this session";
          client ~req:(`Int 3) (P.Terminal_resize { session = alpha; rows = 30; cols = 100 });
          failure (req 3) P.Forbidden "resize is not granted for this session";
          client ~req:(`Int 4) (P.Input_send { session = absent; data = "ls\n" });
          failure (req 4) P.Not_found no_session;
          note "host" "assert: the PTY host received no input and no resize";
        ]);
    vector "write-granted"
      "With input and resize granted, the rows show them, the input reaches \
       the terminal once the PTY host accepted it, and the size claim applies \
       while no other client owns the size."
      ~generated:[ "credential"; "session.created"; "sessions[].created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+input+resize"
       :: hello_writing 1)
      @ [
          client ~req:(`Int 2) P.Sessions_list;
          reply (req 2) (P.Sessions [ row ~rights:[ P.List; P.Input; P.Resize ] alpha ]);
          client ~req:(`Int 3)
            (P.Input_send { session = alpha; data = "echo conformance\n" });
          reply (req 3) P.Written;
          note "host" "assert: alpha received the input lines: echo conformance";
          client ~req:(`Int 4) (P.Terminal_resize { session = alpha; rows = 30; cols = 100 });
          reply (req 4) P.Resized;
          note "host" "assert: alpha's terminal was resized";
        ]);
    vector "write-lease-held"
      "While another writer holds the terminal's input (an account switch), \
       input.send is refused with busy and nothing is written; once it is \
       released, input is written again."
      ~generated:[ "credential"; "session.created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+input" :: hello_writing 1)
      @ [
          client ~req:(`Int 2) (P.Input_send { session = alpha; data = "first\n" });
          reply (req 2) P.Written;
          note "host" "another writer holds alpha's input";
          client ~req:(`Int 3) (P.Input_send { session = alpha; data = "second\n" });
          failure (req 3) P.Busy
            "another writer holds the terminal's input; nothing was written";
          note "host" "the other writer releases alpha's input";
          client ~req:(`Int 4) (P.Input_send { session = alpha; data = "third\n" });
          reply (req 4) P.Written;
          note "host" "assert: alpha received the input lines: first, third";
        ]);
    vector "write-revoked"
      "Input removed by the operator: the next input.send is forbidden and \
       never reaches the terminal; output, still granted, goes on being \
       allowed."
      ~generated:[ "credential"; "session.created"; "sessions[].created" ]
      ((note "host" "live sessions: alpha; grants: alpha list+output+input"
       :: hello_writing 1)
      @ [
          client ~req:(`Int 2) (P.Input_send { session = alpha; data = "before\n" });
          reply (req 2) P.Written;
          note "operator" "sets the rights of alpha for this client to list+output";
          client ~req:(`Int 3) (P.Input_send { session = alpha; data = "after\n" });
          failure (req 3) P.Forbidden "input is not granted for this session";
          client ~req:(`Int 4) P.Sessions_list;
          reply (req 4) (P.Sessions [ row ~rights:[ P.List; P.Output ] alpha ]);
          note "host" "assert: alpha received the input lines: before";
        ]);
  ]

let line value =
  match Mesh_jsonl_value.encode ~max_bytes:max_int value with
  | Ok text -> text
  | Error problem -> failwith (Mesh_jsonl_value.error_message problem)

let rendered () = String.concat "" (List.map (fun v -> line v ^ "\n") vectors)
