(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module W = Mesh_webpush.Webpush

type deps = {
  conf_dir : string;
  getenv : string -> string option;
  post : url:string -> headers:(string * string) list -> body:string -> int;
  random : int -> string;
  now : unit -> float;
  log : string -> unit;
}

type t = {
  deps : deps;
  available : bool;
  answer_buttons : bool;
  subs_lock : Eio.Mutex.t;  (** _subs_lock *)
  key_lock : Eio.Mutex.t;  (** _key_lock *)
  mutable key : W.Vapid_key.t option;  (** _key *)
  actions : W.Actions.t;  (** ACTIONS *)
}

let create deps =
  {
    deps;
    available = deps.getenv "MESH_PUSH" <> Some "0";
    answer_buttons = deps.getenv "MESH_ANSWER_BUTTONS" = Some "1";
    subs_lock = Eio.Mutex.create ();
    key_lock = Eio.Mutex.create ();
    key = None;
    actions = W.Actions.create ();
  }

let available t = t.available
let answer_buttons t = t.answer_buttons
let key_file t = Filename.concat t.deps.conf_dir "vapid.pem"
let subs_file t = Filename.concat t.deps.conf_dir "push.json"

(* use_ro: an exception (an unwritable directory) releases the lock, as a
   threading.Lock's with block does; use_rw would poison it *)
let private_key t =
  Eio.Mutex.use_ro t.key_lock (fun () ->
      match t.key with
      | Some key -> Ok key
      | None -> (
          match W.Files.vapid_key ~random:t.deps.random (key_file t) with
          | Ok key ->
              t.key <- Some key;
              Ok key
          | Error `Unreadable_key -> Error `Unreadable_key))

let public_key t = Result.map W.Vapid_key.public (private_key t)

(* one read-modify-write of push.json *)
let with_subs t f =
  Eio.Mutex.use_ro t.subs_lock (fun () ->
      let subs = W.Files.load_subs (subs_file t) in
      let next, result, changed = f subs in
      if changed then W.Files.save_subs (subs_file t) next;
      result)

let add t sub ~detail =
  with_subs t (fun subs ->
      let next, flag = W.Subs.add ~now:(t.deps.now ()) subs sub ~detail in
      (next, flag, true))

let set_detail t endpoint detail =
  with_subs t (fun subs ->
      let next, found = W.Subs.set_detail subs endpoint detail in
      (next, found, found))

let remove t endpoint =
  with_subs t (fun subs ->
      let next, removed = W.Subs.remove subs endpoint in
      (next, removed, removed))

(* webpush.send_all(push_http, message, subs): each outcome logged as Python
   prints it, a subscription refused for good removed from push.json (its own
   read-modify-write, as remove_sub) *)
let send t message (subs : W.Subs.t) =
  match private_key t with
  | Error `Unreadable_key -> 0
  | Ok key ->
      let module H = struct
        let post = t.deps.post
      end in
      let module D = W.Deliver.Make (H) in
      let outcomes, sent, _ =
        D.send_all ~random:t.deps.random ~key ~now:(t.deps.now ()) ~stored:subs
          subs message
      in
      List.iter2
        (fun s outcome ->
          let host = W.Endpoint.host (W.Subs.endpoint s) in
          match outcome with
          | W.Deliver.Dropped status ->
              t.deps.log
                (Printf.sprintf
                   "push: %s refuses the subscription (%d): dropped" host status);
              ignore (remove t (W.Endpoint.to_string (W.Subs.endpoint s)))
          | W.Deliver.Refused status ->
              t.deps.log (Printf.sprintf "push: %s answered %d" host status)
          | W.Deliver.Unreachable ->
              t.deps.log (Printf.sprintf "push: %s unreachable" host)
          | W.Deliver.Failed -> t.deps.log (Printf.sprintf "push: %s: failed" host)
          | W.Deliver.Sent -> ())
        subs outcomes;
      sent

let send_test t (sub : W.Subscription.t) =
  send t
    (`Assoc
      [
        ("title", `String "Session Mesh");
        ("body", `String "Notifications enabled.");
        ("id", `String "");
      ])
    (W.Subs.of_json
       (`List
          [
            `Assoc
              [
                ("endpoint", `String (W.Endpoint.to_string sub.endpoint));
                ("p256dh", `String sub.p256dh);
                ("auth", `String sub.auth);
              ];
          ]))

(* webpush.load_subs, under the lock of every read-modify-write *)
let subs t = Eio.Mutex.use_ro t.subs_lock (fun () -> W.Files.load_subs (subs_file t))

let notify t message = if t.available then send t message (subs t) else 0

let recipient_key sub =
  let endpoint = W.Endpoint.to_string (W.Subs.endpoint sub) in
  let keys = match W.Subs.keys sub with
    | Some (public, auth) -> [ public; auth ]
    | None -> [] in
  Digestif.SHA256.(to_hex (digest_string (Yojson.Safe.to_string
    (`List (List.map (fun x -> `String x) (endpoint :: keys))))))

let notify_pending t ~already_sent ~on_sent message =
  if not t.available then false
  else
    let stored = subs t in
    let sent = ref already_sent in
    let durable = ref true in
    List.iter (fun sub ->
        let key = recipient_key sub in
        if !durable && not (List.mem key !sent) && send t message [sub] = 1 then
          if on_sent key then sent := key :: !sent else durable := false)
      stored;
    (* Permanent refusals have been removed from the current subscription list. *)
    !durable && !sent <> []
    && List.for_all (fun sub -> List.mem (recipient_key sub) !sent) (subs t)

(* secrets.token_urlsafe(18) *)
let token t () = Mesh_secrets.token_urlsafe (t.deps.random 18)

let issue t ~message ~session =
  W.Actions.with_actions t.actions ~enabled:t.answer_buttons ~now:(t.deps.now ())
    ~token:(token t) ~message ~session

let redeem t ~token ~action =
  W.Actions.redeem t.actions ~now:(t.deps.now ()) ~token ~action
