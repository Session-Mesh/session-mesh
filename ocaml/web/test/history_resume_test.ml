(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* History_resume: what the differential test of
   tests/web-front-history-resume-differential.test.ts cannot reach, because
   server.py would start a real session there: the guards around a start
   (a second click, a restore in flight, a conversation that is live), the
   launch that fails, and the launch request an account resume makes. The
   launch is a recording stub of History_resume.LAUNCH. *)

module A = Mesh_history_state.Agent

let sid = "0a1b2c3d-1111-2222-3333-444455556666"
let write path text =
  let rec mkdir d =
    if not (Sys.file_exists d) then (
      mkdir (Filename.dirname d);
      Sys.mkdir d 0o755)
  in
  mkdir (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let claude_line cwd =
  Printf.sprintf
    {|{"type":"user","timestamp":"2026-10-01T10:00:00Z","cwd":%S,"message":{"content":"hello"}}|}
    cwd
  ^ "\n"

let write_claude_transcript ~home ~work =
  write
    (Filename.concat home (".claude/projects/-x/" ^ sid ^ ".jsonl"))
    (claude_line work)

let codex_line sid cwd =
  Printf.sprintf
    {|{"type":"session_meta","timestamp":"2026-10-01T10:00:00Z","payload":{"id":%S,"cwd":%S,"source":"cli"}}|}
    sid cwd
  ^ "\n"

type fixture = {
  home : string;
  work : string;  (** the folder the conversation ran in *)
  started : G7b_launch.start list ref;
  launch : (G7b_launch.start -> string G7b_error.r) ref;
  timers : (float * (unit -> unit)) list ref;
  live : History_resume.live option ref;
  now : float ref;
  holds : Conversation_holds.t;
  ctx : History_resume.context;
  labelled : string list ref;
}

module Launch (F : sig
  val fixture : fixture Lazy.t
end) : History_resume.LAUNCH = struct
  let new_session s =
    let f = Lazy.force F.fixture in
    f.started := !(f.started) @ [ s ];
    !(f.launch) s

  let resume_command ~agent ~sid =
    let verb = if agent = A.Codex then "resume" else "--resume" in
    Ok
      (String.concat " " [ A.to_string agent; verb; Front_history.Sid.to_string sid ])

  let pi_transcript ~sid:_ ~root:_ = None

  let restore_label ~name ~agent:_ ~sid:_ =
    let f = Lazy.force F.fixture in
    f.labelled := name :: !(f.labelled)
end

let lock = { History_resume.locked = (fun f -> f ()) }

let context_revision = String.make 64 'c'

let valid_context ~backend root =
  let variable, extra_role =
    match backend with
    | "claude" -> ("CLAUDE_CONFIG_DIR", "history")
    | "codex" -> ("CODEX_HOME", "state")
    | _ -> Alcotest.failf "unexpected profile backend: %s" backend
  in
  let unset =
    G5_env.provider_overrides @ G5_env.account_overrides variable
    |> List.sort_uniq String.compare
  in
  `Assoc
    [
      ("backend", `String backend);
      ("id", `String "work");
      ("label", `String "Work");
      ("roots", `Assoc [ ("config", `String root); (extra_role, `String (root ^ "-extra")) ]);
      ("env", `Assoc [ (variable, `String root) ]);
      ("unset", `List (List.map (fun name -> `String name) unset));
      ("registry_revision", `String (String.make 64 'b'));
      ("context_revision", `String context_revision);
    ]

let with_fixture ?(native = false) ?(transcript = true) k =
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let home = Filename.temp_dir "history-resume" "" in
  let work = Filename.concat home "work" in
  Sys.mkdir work 0o755;
  if transcript then write_claude_transcript ~home ~work;
  let e =
    {
      (Mesh_history_index.env_of_process ()) with
      Mesh_history_index.home;
      claude = Filename.concat home ".claude";
      codex = Filename.concat home ".codex";
      cache_file = Filename.concat home "history.json";
      conf_dir = home;
    }
  in
  let h =
    Front_history.create
      {
        Front_history.env = e;
        opencode = Mesh_history_index.no_opencode;
        oc_texts = (fun ~kind:_ ~sid:_ ~after:_ ~upto:_ -> None);
        codex_titles = (fun ~db:_ -> Error ());
        database = None;
      }
  in
  Front_history.start ~sw ~clock:(Eio.Stdenv.clock env) h;
  ignore
    (Front_history.await_scan h (Front_history.scan h) ~timeout:30.
      : [ `Done | `Timed_out ]);
  let account_root = Filename.concat home "profile" in
  let started = ref [] and timers = ref [] and live = ref None in
  let now = ref 0. in
  let holds = Conversation_holds.create ~now:(fun () -> !now) in
  let launch = ref (fun (s : G7b_launch.start) -> Ok (s.base ^ "-1")) in
  let labelled = ref [] in
  let rec fixture =
    lazy
      {
        home;
        work;
        started;
        launch;
        timers;
        live;
        now;
        holds;
        labelled;
        ctx =
          {
            History_resume.history = h;
            accounts = History_accounts.none;
            holds;
            live_where = (fun _ _ -> !live);
            restore_lock = lock;
            organisation_lock = lock;
            profile_context =
              (fun ~account ~agent ->
                History_resume.profile_context
                  ~accounts:
                    (History_accounts.of_state
                       ~native:(fun () -> native)
                       ~refresh:(fun () -> ())
                       ~state:(fun () ->
                         { G5_aliases.accounts = []; launch_profiles = None }))
                  ~fetch:(fun ~backend ~account:_ ~expected_revision:_ ->
                    G5_aliases.Answered (valid_context ~backend account_root))
                  ~account ~agent);
            home;
            is_dir = Sys.file_exists;
            grace = 20.;
            call_later = (fun d f -> timers := !timers @ [ (d, f) ]);
            log = (fun _ -> ());
          };
      }
  in
  let module L = Launch (struct
    let fixture = fixture
  end) in
  let module R = History_resume.Make (L) in
  let f = Lazy.force fixture in
  Fun.protect
    ~finally:(fun () -> Front_history.shutdown h)
    (fun () -> k f (R.resume f.ctx) account_root)

let body ?(agent = "claude") ?(id = sid) ?account () =
  Yojson.Safe.to_string
    (`Assoc
       ([ ("agent", `String agent); ("id", `String id) ]
       @ match account with None -> [] | Some a -> [ ("account", a) ]))

let status = function
  | Ok { G7b_body.status; _ } -> (status, "")
  | Error (G7b_error.Http h) ->
      (G7b_error.code h.status, G7b_error.text_of h)
  | Error _ -> (-1, "failure")

let answer = Alcotest.(pair int string)
let name_of = function
  | Ok { G7b_body.body = `Assoc [ ("id", `String n) ]; _ } -> n
  | Ok _ | Error _ -> "?"

let refusals () =
  with_fixture @@ fun f resume _ ->
  let check label expected b =
    Alcotest.check answer label expected (status (resume b))
  in
  check "not JSON" (400, "JSON object expected") "{";
  check "an array" (400, "JSON object expected") "[]";
  check "no agent" (400, "400: Bad Request") {|{"id":"0a1b2c3d-1111-2222-3333-444455556666"}|};
  check "unknown agent" (400, "400: Bad Request") (body ~agent:"nobody" ());
  check "short id" (400, "400: Bad Request") (body ~id:"short" ());
  check "id with a dash first" (400, "400: Bad Request") (body ~id:"-abcdefgh" ());
  check "id of the wrong type" (400, "400: Bad Request")
    {|{"agent":"claude","id":true}|};
  check "a float id" (400, "400: Bad Request")
    {|{"agent":"claude","id":12345678.5}|};
  check "an integer id names a conversation" (404, "Session not found")
    {|{"agent":"claude","id":12345678}|};
  check "account of the wrong type" (400, History_resume.account_unknown)
    (body ~account:(`Int 5) ());
  check "account out of the pattern" (400, History_resume.account_unknown)
    (body ~account:(`String "Work") ());
  check "empty account" (400, History_resume.account_unknown)
    (body ~account:(`String "") ());
  check "unindexed conversation" (404, "Session not found")
    (body ~id:"ffffffff-0000-0000-0000-000000000000" ());
  Alcotest.(check int) "nothing started" 0 (List.length !(f.started));
  Alcotest.(check (list string)) "nothing held" [] (Conversation_holds.resuming f.holds)

let start_and_guards () =
  with_fixture @@ fun f resume _ ->
  let first = resume (body ~account:`Null ()) in
  Alcotest.(check string) "the new session" "work-claude-1" (name_of first);
  (match !(f.started) with
  | [ s ] ->
      Alcotest.(check string) "base" "work-claude" s.base;
      Alcotest.(check string) "cwd" f.work s.cwd;
      Alcotest.(check (option string)) "command"
        (Some ("claude --resume " ^ sid)) s.command;
      Alcotest.(check (option string)) "agent" (Some "claude") s.agent;
      Alcotest.(check (option string)) "known agent" (Some "claude") s.known_agent;
      Alcotest.(check bool) "conversation" true
        (s.conversation = Some ("claude", sid, "launch:history"));
      Alcotest.(check (option string)) "no account" None s.account
  | l -> Alcotest.failf "%d launches" (List.length l));
  Alcotest.(check (list string)) "the label step ran" [ "work-claude-1" ] !(f.labelled);
  Alcotest.(check (list string)) "held" [ sid ] (Conversation_holds.resuming f.holds);
  Alcotest.check answer "a second click" (409, "Resume already in progress")
    (status (resume (body ())));
  Alcotest.(check int) "no second agent" 1 (List.length !(f.started));
  (match !(f.timers) with
  | [ (delay, release) ] ->
      Alcotest.(check (float 0.)) "grace" 20. delay;
      release ()
  | l -> Alcotest.failf "%d timers" (List.length l));
  Alcotest.(check (list string)) "released" [] (Conversation_holds.resuming f.holds);
  Alcotest.check answer "just resumed: held like a restore"
    (409, "This conversation was just restored: nothing was started")
    (status (resume (body ())));
  f.now := 121.;
  Alcotest.(check string) "after the hold, a new session starts" "work-claude-1"
    (name_of (resume (body ())));
  Alcotest.(check int) "second agent" 2 (List.length !(f.started))

let live_conversation () =
  with_fixture @@ fun f resume _ ->
  f.live :=
    Some { History_resume.location = Mesh_session "work-claude-9"; host = None; guessed = false };
  Alcotest.(check string) "a no-op naming the live session" "work-claude-9"
    (name_of (resume (body ())));
  Alcotest.(check int) "nothing started" 0 (List.length !(f.started));
  Alcotest.(check (list string)) "grace armed" [ sid ] (Conversation_holds.resuming f.holds);
  Alcotest.(check int) "one timer" 1 (List.length !(f.timers));
  (match !(f.timers) with [ (_, r) ] -> r () | _ -> ());
  Alcotest.check answer "the live no-op holds the conversation like a start"
    (409, "This conversation was just restored: nothing was started")
    (status (resume (body ())));
  f.now := 500.;
  f.live :=
    Some { History_resume.location = Mesh_session "n"; host = Some "laptop"; guessed = true };
  Alcotest.check answer "a guessed identity"
    (409, "claude may still be running in laptop: its conversation id is only a guess, check that terminal first")
    (status (resume (body ())));
  f.live := Some { History_resume.location = Mesh_session "n"; host = None; guessed = true };
  Alcotest.check answer "a guessed identity, no host"
    (409, "claude may still be running in the mesh: its conversation id is only a guess, check that terminal first")
    (status (resume (body ())));
  f.live :=
    Some { History_resume.location = External_terminal; host = Some "laptop:pts/3"; guessed = false };
  Alcotest.check answer "outside the mesh"
    (409, "This conversation is running in laptop:pts/3: use \xe2\x80\x9cRestart\xe2\x80\x9d on that terminal")
    (status (resume (body ())));
  Alcotest.(check (list string)) "refusals hold nothing" [] (Conversation_holds.resuming f.holds)

let failed_launch () =
  with_fixture @@ fun f resume _ ->
  f.launch := (fun _ -> Error (G7b_error.http ~text:"no" Service_unavailable));
  Alcotest.check answer "refused" (503, "no") (status (resume (body ())));
  Alcotest.(check (list string)) "released" [] (Conversation_holds.resuming f.holds);
  Alcotest.(check (list string)) "not remembered" [] (Conversation_holds.recent f.holds);
  Alcotest.(check int) "no timer" 0 (List.length !(f.timers));
  f.launch := (fun _ -> Error (G7b_error.http ~cls:Creation_uncertain ~text:"?" Service_unavailable));
  Alcotest.check answer "uncertain" (503, "?") (status (resume (body ())));
  Alcotest.(check (list string)) "released" [] (Conversation_holds.resuming f.holds);
  Alcotest.(check (list string)) "the agent may still start: held" [ sid ]
    (Conversation_holds.recent f.holds);
  Alcotest.check answer "so a retry is refused"
    (409, "This conversation was just restored: nothing was started")
    (status (resume (body ())))

let retry_after_index () =
  with_fixture ~transcript:false @@ fun f resume _ ->
  let request = body () in
  Alcotest.check answer "the transcript is absent" (404, "Session not found")
    (status (resume request));
  Alcotest.(check int) "nothing started" 0 (List.length !(f.started));
  write_claude_transcript ~home:f.home ~work:f.work;
  let history = f.ctx.history in
  (match Front_history.await_scan history (Front_history.scan history) ~timeout:30. with
  | `Done -> ()
  | `Timed_out -> Alcotest.fail "the new transcript was not indexed");
  let result = resume request in
  Alcotest.check answer "the same request succeeds" (200, "") (status result);
  Alcotest.(check string) "the resumed session" "work-claude-1" (name_of result);
  Alcotest.(check int) "one launch after indexing" 1 (List.length !(f.started))

let concurrent_click () =
  with_fixture @@ fun f resume _ ->
  let gate, release = Eio.Promise.create () in
  f.launch := (fun s -> Eio.Promise.await gate; Ok (s.base ^ "-1"));
  let first = ref (Error (G7b_error.http Bad_request)) and second = ref (0, "") in
  Eio.Fiber.both
    (fun () -> first := resume (body ()))
    (fun () ->
      second := status (resume (body ()));
      Eio.Promise.resolve release ());
  Alcotest.check answer "the second click" (409, "Resume already in progress") !second;
  Alcotest.(check string) "the first starts" "work-claude-1" (name_of !first);
  Alcotest.(check int) "exactly one launch" 1 (List.length !(f.started))

let cancelled_launch () =
  with_fixture @@ fun f resume _ ->
  let entered, signal = Eio.Promise.create () in
  f.launch := (fun _ -> Eio.Promise.resolve signal (); Eio.Fiber.await_cancel ());
  Eio.Fiber.first
    (fun () -> ignore (resume (body ()) : _ result))
    (fun () -> Eio.Promise.await entered);
  Alcotest.(check (list string)) "the claim is released" [] (Conversation_holds.resuming f.holds);
  Alcotest.(check (list string)) "the conversation is remembered" [ sid ]
    (Conversation_holds.recent f.holds)

let folder_gone () =
  with_fixture @@ fun f resume _ ->
  Sys.rmdir f.work;
  Alcotest.check answer "folder"
    (400, "The session folder no longer exists: " ^ f.work)
    (status (resume (body ())));
  Alcotest.(check (list string)) "released" [] (Conversation_holds.resuming f.holds)

let accounts () =
  with_fixture @@ fun f resume _ ->
  Alcotest.check answer "profiles off"
    (409, "Account profiles are not enabled; resume refused")
    (status (resume (body ~account:(`String "work") ())));
  Alcotest.check answer "an account for opencode"
    (400, "An account applies to Claude, Codex and Pi conversations only")
    (status (resume (body ~agent:"opencode" ~account:(`String "work") ())));
  Alcotest.check answer "pi without profiles"
    (409, G5_env.pi_unavailable)
    (status (resume (body ~agent:"pi" ~account:(`String "work") ())));
  Alcotest.(check int) "nothing started" 0 (List.length !(f.started))

let account_transcripts () =
  let profile_sid = "11111111-2222-4333-8444-555555555555" in
  List.iter
    (fun (agent, verb, transcript, file) ->
      with_fixture ~native:true @@ fun f resume root ->
      let request = body ~agent ~id:profile_sid ~account:(`String "work") () in
      Alcotest.check answer (agent ^ " is absent from the profile")
        (409, "The conversation is not in this account's folder; resume refused")
        (status (resume request));
      Alcotest.(check int) "nothing started" 0 (List.length !(f.started));
      let cwd = Filename.concat f.home "profile-project" in
      Sys.mkdir cwd 0o755;
      write (Filename.concat root file) (transcript cwd);
      Alcotest.(check string) "the new session" ("profile-project-" ^ agent ^ "-1")
        (name_of (resume request));
      match !(f.started) with
      | [ s ] ->
          Alcotest.(check string) "cwd from the profile transcript" cwd s.cwd;
          Alcotest.(check (option string)) "account" (Some "work") s.account;
          Alcotest.(check (option string)) "context revision"
            (Some context_revision) s.account_revision;
          Alcotest.(check (option string)) "known agent" (Some agent) s.known_agent;
          Alcotest.(check (option string)) "resume command"
            (Some (String.concat " " [ agent; verb; profile_sid ])) s.command
      | l -> Alcotest.failf "%d launches" (List.length l))
    [
      ("claude", "--resume", claude_line, "projects/-y/" ^ profile_sid ^ ".jsonl");
      ( "codex", "resume", codex_line profile_sid,
        "sessions/2026/10/01/rollout-2026-10-01T10-00-00-" ^ profile_sid ^ ".jsonl" );
    ]

let grace () =
  let check raw expected message =
    let g, m = History_resume.grace_of_env raw in
    Alcotest.(check (float 0.)) "grace" expected g;
    Alcotest.(check (option string)) "message" message m
  in
  check None 20. None;
  check (Some "") 20. None;
  check (Some "  ") 20. None;
  check (Some "5") 5. None;
  check (Some " 2.5 ") 2.5 None;
  check (Some "1") 1. None;
  check (Some "60") 60. None;
  let bad v =
    check (Some v) 20.
      (Some
         (Printf.sprintf
            "MESH_HISTORY_RESUME_GRACE='%s' ignored: expected a number of seconds from 1 to 60; using 20"
            v))
  in
  List.iter bad [ "0.5"; "61"; "abc"; "nan"; "inf"; "0x10" ]

let () =
  Alcotest.run "history_resume"
    [
      ( "resume",
        [
          Alcotest.test_case "refusals" `Quick refusals;
          Alcotest.test_case "start and guards" `Quick start_and_guards;
          Alcotest.test_case "a live conversation" `Quick live_conversation;
          Alcotest.test_case "a failed launch" `Quick failed_launch;
          Alcotest.test_case "retry after indexing the transcript" `Quick retry_after_index;
          Alcotest.test_case "a concurrent click" `Quick concurrent_click;
          Alcotest.test_case "a cancelled launch" `Quick cancelled_launch;
          Alcotest.test_case "folder gone" `Quick folder_gone;
          Alcotest.test_case "accounts" `Quick accounts;
          Alcotest.test_case "profile-only transcripts can be resumed" `Quick
            account_transcripts;
          Alcotest.test_case "grace" `Quick grace;
        ] );
    ]
