(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Store = Mesh_watch_store

type outcome = Accepted | Not_delivered | Unknown
type error = Denied | Forge_failed | Storage of Store.error

type observation = { events : Store.occurrence list; display_title : Store.display_title option }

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
               ?display_title:baseline.display_title))

let rec each f = function
  | [] -> Ok ()
  | x :: xs ->
      let* () = f x in
      each f xs

let poll hooks store (sub : Store.subscription) =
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
  let fetched = read hooks ~recipient:sub.recipient ~binding:sub.binding in
  let* () = authorize () in
  let observed =
    match fetched with
    | Ok observation -> call (fun () -> Store.observe ?display_title:observation.display_title
                               store watch observation.events)
    | Error e -> Error e
  in
  let* () =
    match observed with
    | Ok () | Error (Forge_failed | Storage (Store.Limit | Store.Invalid)) ->
        (* A failed observation leaves the previous queue intact. In
           particular, a full history must not strand earlier notices. *)
        Ok ()
    | Error (Denied | Storage (Store.Revoked | Store.Storage)) as failure ->
        failure
  in
  (* One bounded batch of pending events; how many were accepted. *)
  let deliver_batch () =
    let* pending = call (fun () -> Store.pending store watch) in
    let accepted = ref 0 in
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
            | Ok () ->
                let outcome = hooks.deliver sub d in
                if outcome = Accepted then incr accepted;
                resolve d outcome)
        pending
    in
    Ok (pending, !accepted)
  in
  let* delivered = deliver_batch () in
  match observed with
  | Error (Storage Store.Limit) ->
      (* The history is full: deliver what is still pending, batch after
         batch while deliveries are accepted, then stop the watch, which
         notifies the agent once. *)
      let rec drain = function
        | [], _ | _, 0 -> Ok ()
        | _ ->
            let* next = deliver_batch () in
            drain next
      in
      let* () = drain delivered in
      let* () = call (fun () -> Store.stop_at_limit store watch) in
      observed
  | _ -> observed
