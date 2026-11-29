(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids
module State = Board_state
module Document = Board_document

type storage_error = Unavailable | Corrupt_not_preserved | Save_failed
type error = Conflict | Revision_unavailable | Storage of storage_error

type current
type needs_upgrade
type reset

type _ loaded =
  | Current : State.t -> current loaded
  | Needs_upgrade : State.t -> needs_upgrade loaded
  | Reset : reset loaded

type any_loaded = Loaded : _ loaded -> any_loaded

module type BACKEND = sig
  type t
  type _ lock
  type 'a scope = { run : 'l. 'l lock -> 'a }

  val with_lock : t -> 'a scope -> ('a, storage_error) result
  val load : _ lock -> (any_loaded, storage_error) result
  val save : _ lock -> State.t -> (unit, storage_error) result
end

type summary = { revision : Revision.t; element_count : int; provenance : Provenance.t }
type change = { before : summary; after : summary; diff : Document.Diff.t }

let ( let* ) = Result.bind

(* The state to start from, and the write an old store owes: an upgrade is
   persisted by the first locked reader even when the operation then fails. *)
let initial : type s. s loaded -> State.t = function
  | Current s -> s
  | Needs_upgrade s -> s
  | Reset -> State.empty

let to_write : type s. s loaded -> State.t option -> State.t option =
 fun loaded next ->
  match loaded, next with
  | Needs_upgrade s, None -> Some s
  | Needs_upgrade _, Some n -> Some n
  | Current _, n -> n
  | Reset, n -> n

let summary_of document provenance =
  { revision = Document.revision document; element_count = Document.element_count document; provenance }

let documents entry =
  match entry with
  | None -> [ (Document.empty, Provenance.Legacy_unknown) ]
  | Some (e : State.entry) ->
      List.map (fun (s : State.snapshot) -> (s.document, s.provenance)) (State.History.to_list e.history)
      @ [ (e.document, e.provenance) ]

module Make (B : BACKEND) = struct
  (* [f] sees the locked state and returns its result with the state to write.
     A failed operation can still owe a write (see [to_write]). *)
  let transaction store (f : State.t -> ('a, error) result * State.t option) =
    let scope =
      { B.run =
          (fun lock ->
            let* (Loaded loaded) = B.load lock in
            let outcome, next = f (initial loaded) in
            match to_write loaded next with
            | None -> Ok outcome
            | Some state -> Result.map (fun () -> outcome) (B.save lock state)) }
    in
    match B.with_lock store scope with
    | Error e -> Error (Storage e)
    | Ok (Error e) -> Error (Storage e)
    | Ok (Ok outcome) -> outcome

  let read store member f = transaction store (fun state -> (Ok (f (State.Live.entry state member)), None))

  let get store member =
    read store member (function Some (e : State.entry) -> e.document | None -> Document.empty)

  let current_of entry =
    match entry with
    | Some (e : State.entry) -> (e.document, e.history, e.provenance)
    | None -> (Document.empty, State.History.empty, Provenance.Legacy_unknown)

  let commit state member entry ~saved ~writer ~at =
    let identity = State.Live.identity member in
    let current, history, current_provenance = current_of entry in
    let history = State.History.push history { document = current; provenance = current_provenance; at } in
    ( Ok saved,
      Some
        (State.set state identity.name
           { created = identity.created; document = saved; history; provenance = Provenance.Written_by writer }) )

  let replace store member ~document ~writer ~at =
    transaction store (fun state ->
        let entry = State.Live.entry state member in
        let current, _, _ = current_of entry in
        match
          Revision.advance (Revision.Expected.of_revision (Document.revision document))
            ~current:(Document.revision current)
        with
        | Error `Stale -> (Error Conflict, None)
        | Ok next -> commit state member entry ~saved:(Document.with_revision document next) ~writer ~at)

  let restore store member ~revision ~expected ~writer ~at =
    transaction store (fun state ->
        let entry = State.Live.entry state member in
        let current, _, _ = current_of entry in
        match Revision.advance expected ~current:(Document.revision current) with
        | Error `Stale -> (Error Conflict, None)
        | Ok next -> (
            let retained = List.map fst (documents entry) in
            match List.filter (fun d -> Revision.equal (Document.revision d) revision) retained with
            | [ found ] -> commit state member entry ~saved:(Document.with_revision found next) ~writer ~at
            | [] | _ :: _ :: _ -> (Error Revision_unavailable, None)))

  let transfer store ~from ~into =
    transaction store (fun state ->
        match State.find state from.State.Identity.name with
        | Some old when Created.equal old.created from.created ->
            let state = State.remove state from.name in
            (Ok true, Some (State.set state into.State.Identity.name { old with created = into.created }))
        | Some _ | None -> (Ok false, None))

  let remove store (identity : State.Identity.t) =
    transaction store (fun state ->
        match State.find state identity.name with
        | Some e when Created.equal e.created identity.created -> (Ok true, Some (State.remove state identity.name))
        | Some _ | None -> (Ok false, None))

  let revisions store member =
    read store member (fun entry -> List.map (fun (d, p) -> summary_of d p) (documents entry))

  let revision store member wanted =
    let* all = revisions store member in
    match List.filter (fun s -> Revision.equal s.revision wanted) all with
    | [ one ] -> Ok (Some one)
    | [] | _ :: _ :: _ -> Ok None

  let revision_diff store member ~before ~after =
    read store member (fun entry ->
        let docs = List.map fst (documents entry) in
        let pick r = List.filter (fun d -> Revision.equal (Document.revision d) r) docs in
        match pick before, pick after with
        | [ b ], [ a ] -> Document.diff b a
        | _, _ -> Document.Diff.Unavailable)

  let latest_change store member =
    read store member (fun entry ->
        match entry with
        | None -> None
        | Some e -> (
            match State.History.last e.history with
            | None -> None
            | Some previous -> (
                match Document.diff previous.document e.document with
                | Document.Diff.Unavailable -> None
                | Document.Diff.Available _ as diff ->
                    Some
                      { before = summary_of previous.document previous.provenance;
                        after = summary_of e.document e.provenance; diff })))
end
