(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Store = Mesh_watch_store

type outcome = Accepted | Not_delivered | Unknown
type error = Denied | Forge_failed | Storage of Store.error

type observation = {
  events : Store.occurrence list;
  display_title : Store.display_title option;
  activity : Store.activity option;
  signals : Mesh_forge_signals.t;
}

type hooks = {
  blocking : 'a. (unit -> 'a) -> 'a;
  authorize : recipient:Mesh_mail_ids.Identity.t -> binding:string -> bool;
  read :
    recipient:Mesh_mail_ids.Identity.t ->
    binding:string ->
    (observation, unit) result;
  deliver : Store.subscription -> Store.delivery -> outcome;
  receipt : Store.subscription -> Store.delivery -> outcome;
}

let ( let* ) = Result.bind
let storage r = Result.map_error (fun e -> Storage e) r

let authorize hooks ~recipient ~binding =
  if hooks.authorize ~recipient ~binding then Ok () else Error Denied

let read hooks ~recipient ~binding =
  hooks.read ~recipient ~binding |> Result.map_error (fun () -> Forge_failed)

let register hooks store ~recipient ~binding =
  let* () = authorize hooks ~recipient ~binding in
  let* existing =
    storage (hooks.blocking (fun () -> Store.find store ~recipient ~binding))
  in
  match existing with
  | `Watching watch ->
      let* () = authorize hooks ~recipient ~binding in
      Ok watch
  | `Approved approval ->
      (* The baseline commits only into the activation it was read for. *)
      let* baseline = read hooks ~recipient ~binding in
      let* () = authorize hooks ~recipient ~binding in
      storage
        (hooks.blocking (fun () ->
             Store.register store ~approval ~recipient ~binding ~baseline:baseline.events
               ?activity:baseline.activity ?display_title:baseline.display_title
               ~signals:baseline.signals))

let rec each f = function
  | [] -> Ok ()
  | x :: xs ->
      let* () = f x in
      each f xs

let poll ?(now = Unix.gettimeofday) hooks store (sub : Store.subscription) =
  let authorize () =
    authorize hooks ~recipient:sub.recipient ~binding:sub.binding
  in
  let watch = sub.watch in
  let call f = storage (hooks.blocking f) in
  let resolve d outcome =
    match outcome with
    | Unknown -> Ok ()
    | Accepted ->
        call (fun () -> Store.resolve store watch d `Accepted)
        |> Result.map ignore
    | Not_delivered ->
        call (fun () -> Store.resolve store watch d `Not_delivered)
        |> Result.map ignore
  in
  let* () = authorize () in
  let* claimed = call (fun () -> Store.claimed store watch) in
  let* () =
    each
      (fun d ->
        let* () = authorize () in
        resolve d (hooks.receipt sub d))
      claimed
  in
  (* Only the upstream read is scheduled. Local retries must keep running. *)
  let* due = call (fun () -> Store.due store watch ~now:(now ())) in
  let observed =
    if not due then Ok ()
    else
      let* observation = read hooks ~recipient:sub.recipient ~binding:sub.binding in
      let* () = authorize () in
      call (fun () ->
          Store.observe ?activity:observation.activity
            ?display_title:observation.display_title ~signals:observation.signals
            store watch observation.events)
  in
  let* () =
    match observed with
    | Ok () | Error (Forge_failed | Storage Store.Invalid) ->
        (* A failed read or invalid observation leaves earlier deliveries eligible. *)
        Ok ()
    | Error (Denied | Storage (Store.Limit | Store.Revoked | Store.Storage)) as failure ->
        failure
  in
  let* pending = call (fun () -> Store.pending store watch) in
  let* () =
    each
      (fun d ->
        let* () = authorize () in
        let* claimed = call (fun () -> Store.claim store watch d) in
        if not claimed then Ok ()
        else
          match authorize () with
          | Error e ->
              let* () = resolve d Not_delivered in
              Error e
          | Ok () -> resolve d (hooks.deliver sub d))
      pending
  in
  observed
