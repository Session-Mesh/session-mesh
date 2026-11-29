(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids
module J = Yojson.Safe
module State = Board_state
module Document = Board_document

type frame_error = Malformed_frame

type argument_error =
  | Bad_document of Document.error
  | Bad_provenance
  | Bad_date
  | Bad_restore
  | Bad_identity

type request =
  | Get of { name : Name.t; live : State.Live.t }
  | Replace of { name : Name.t; document : Document.t; writer : Writer.t; at : Instant.t; live : State.Live.t }
  | Restore of
      { name : Name.t; revision : Revision.t; expected : Revision.Expected.t; writer : Writer.t; at : Instant.t;
        live : State.Live.t }
  | Transfer of { from : State.Identity.t; into : State.Identity.t }
  | Remove of State.Identity.t
  | Revisions of { name : Name.t; live : State.Live.t }
  | Revision of { name : Name.t; revision : Revision.t option; live : State.Live.t }
  | Revision_diff of { name : Name.t; before : Revision.t option; after : Revision.t option; live : State.Live.t }
  | Latest_change of { name : Name.t; live : State.Live.t }
  | Validate of Document.t

type decode_error = Frame of frame_error | Argument of argument_error

let ( let* ) = Result.bind
let malformed = Error (Frame Malformed_frame)
let need = function Some v -> Ok v | None -> malformed

(* ---- decoding: the one place raw request JSON is read ---- *)

let name_of = function `String s -> need (Name.of_string s) | _ -> malformed

let live_of = function
  | `List sessions ->
      let identity s =
        match Board_json.exact_object [ "name"; "created" ] s with
        | None -> malformed
        | Some get -> (
            match get "name", Option.bind (Board_json.number (get "created")) Created.of_float with
            | `String name, Some created ->
                let* name = need (Name.of_string name) in
                Ok { State.Identity.name; created }
            | _, _ -> malformed)
      in
      let rec all acc = function
        | [] -> Ok (State.Live.of_sessions (List.rev acc))
        | s :: rest ->
            let* i = identity s in
            all (i :: acc) rest
      in
      all [] sessions
  | _ -> malformed

let revision_of = function `Int i -> Revision.of_int i | _ -> None
let writer_of = function `String s -> Writer.of_string s | _ -> None
let instant_of j = Option.bind (Board_json.number j) Instant.of_float

let argument e = Error (Argument e)

let decode_request frame =
  let limits = { Mesh_jsonl_value.max_bytes = 16 * 1024 * 1024; max_depth = 4096; invalid_utf8 = Reject } in
  match Board_json.decode limits Board_json.Refuse Board_json.Refuse_lone frame with
  | Error Mesh_jsonl_value.Too_deep -> argument (Bad_document Document.Malformed)
  | Error Mesh_jsonl_value.Too_large -> argument (Bad_document Document.Too_large)
  | Error (Mesh_jsonl_value.Invalid _) -> malformed
  | Ok json -> (
      let fields keys = need (Board_json.exact_object ([ "version"; "op" ] @ keys) json) in
      let* header = match json with `Assoc l -> need (List.assoc_opt "op" l) | _ -> malformed in
      let* () = match json with `Assoc l when List.assoc_opt "version" l = Some (`Int 1) -> Ok () | _ -> malformed in
      let document_of j = match Document.of_json j with Ok d -> Ok d | Error e -> argument (Bad_document e) in
      match header with
      | `String "get" ->
          let* get = fields [ "name"; "sessions" ] in
          let* name = name_of (get "name") in
          let* live = live_of (get "sessions") in
          Ok (Get { name; live })
      | `String "replace" ->
          let* get = fields [ "name"; "document"; "provenance"; "at"; "sessions" ] in
          let* name = name_of (get "name") in
          (* The order of the checks is that of the former implementation. *)
          let* document = document_of (get "document") in
          let* writer = match writer_of (get "provenance") with Some w -> Ok w | None -> argument Bad_provenance in
          let* at = match instant_of (get "at") with Some a -> Ok a | None -> argument Bad_date in
          let* live = live_of (get "sessions") in
          Ok (Replace { name; document; writer; at; live })
      | `String "restore" ->
          let* get = fields [ "name"; "revision"; "expected_revision"; "provenance"; "at"; "sessions" ] in
          let* name = name_of (get "name") in
          let* revision, expected =
            match revision_of (get "revision"), revision_of (get "expected_revision"), writer_of (get "provenance") with
            | Some r, Some e, Some _ -> Ok (r, Revision.Expected.of_revision e)
            | None, _, _ | _, None, _ | _, _, None -> argument Bad_restore
          in
          let* writer = need (writer_of (get "provenance")) in
          let* at = match instant_of (get "at") with Some a -> Ok a | None -> argument Bad_date in
          let* live = live_of (get "sessions") in
          Ok (Restore { name; revision; expected; writer; at; live })
      | `String "transfer" ->
          let* get = fields [ "old_name"; "old_created"; "new_name"; "new_created" ] in
          let* old_name = name_of (get "old_name") in
          let* new_name = name_of (get "new_name") in
          let created j = Option.bind (Board_json.number j) Created.of_float in
          (match created (get "old_created"), created (get "new_created") with
           | Some oc, Some nc ->
               Ok (Transfer { from = { name = old_name; created = oc }; into = { name = new_name; created = nc } })
           | None, _ | _, None -> argument Bad_identity)
      | `String "remove" ->
          let* get = fields [ "name"; "created" ] in
          let* name = name_of (get "name") in
          (match Option.bind (Board_json.number (get "created")) Created.of_float with
           | Some created -> Ok (Remove { name; created })
           | None -> argument Bad_identity)
      | `String "revisions" ->
          let* get = fields [ "name"; "sessions" ] in
          let* name = name_of (get "name") in
          let* live = live_of (get "sessions") in
          Ok (Revisions { name; live })
      | `String "revision" ->
          let* get = fields [ "name"; "revision"; "sessions" ] in
          let* name = name_of (get "name") in
          let* live = live_of (get "sessions") in
          Ok (Revision { name; revision = revision_of (get "revision"); live })
      | `String "revision_diff" ->
          let* get = fields [ "name"; "before"; "after"; "sessions" ] in
          let* name = name_of (get "name") in
          let* live = live_of (get "sessions") in
          Ok
            (Revision_diff
               { name; before = revision_of (get "before"); after = revision_of (get "after");
                 live })
      | `String "latest_change" ->
          let* get = fields [ "name"; "sessions" ] in
          let* name = name_of (get "name") in
          let* live = live_of (get "sessions") in
          Ok (Latest_change { name; live })
      | `String "validate" ->
          let* get = fields [ "document" ] in
          let* document = document_of (get "document") in
          Ok (Validate document)
      | _ -> malformed)

(* ---- encoding ---- *)

type reply_error = Not_live | Store of Board_store.error | Rejected of argument_error

let kind_and_message = function
  | Not_live -> ("not_live", "")
  | Store Board_store.Conflict -> ("conflict", "")
  | Store Board_store.Revision_unavailable -> ("value", "Whiteboard revision unavailable")
  | Store (Board_store.Storage Board_store.Unavailable) -> ("storage", "Whiteboard storage unavailable")
  | Store (Board_store.Storage Board_store.Corrupt_not_preserved) ->
      ("storage", "Whiteboard document corrupted, cannot save")
  | Store (Board_store.Storage Board_store.Save_failed) -> ("storage", "Could not save the whiteboard")
  | Rejected (Bad_document Document.Malformed) -> ("value", "Invalid Excalidraw document")
  | Rejected (Bad_document Document.Too_large) -> ("value", "Excalidraw document too large")
  | Rejected Bad_provenance -> ("value", "Invalid whiteboard provenance")
  | Rejected Bad_date -> ("value", "Invalid whiteboard date")
  | Rejected Bad_restore -> ("value", "Invalid whiteboard restore")
  | Rejected Bad_identity -> ("value", "Invalid whiteboard identity")

let reply_json = function
  | Ok result -> `Assoc [ ("version", `Int 1); ("result", result) ]
  | Error e ->
      let kind, message = kind_and_message e in
      `Assoc
        [ ("version", `Int 1); ("error", `Assoc [ ("kind", `String kind); ("message", `String message) ]) ]

let unavailable = `Assoc [ ("status", `String "unavailable") ]

let diff_fields = function
  | Document.Diff.Unavailable -> None
  | Document.Diff.Available { added; removed; modified } ->
      Some [ ("added", `Int added); ("removed", `Int removed); ("modified", `Int modified) ]

let diff_json d =
  match diff_fields d with Some f -> `Assoc (("status", `String "available") :: f) | None -> unavailable

let summary_json (s : Board_store.summary) =
  `Assoc
    [ ("version", `Int (Revision.to_int s.revision)); ("element_count", `Int s.element_count);
      ("status", `String "available"); ("provenance", `String (Provenance.to_string s.provenance)) ]

let side_json (s : Board_store.summary) =
  `Assoc
    [ ("version", `Int (Revision.to_int s.revision)); ("element_count", `Int s.element_count);
      ("provenance", `String (Provenance.to_string s.provenance)) ]

let change_json (c : Board_store.change) =
  `Assoc
    [ ("status", `String "available"); ("from", side_json c.before); ("to", side_json c.after);
      ("diff", `Assoc (Option.value (diff_fields c.diff) ~default:[])) ]

(* ---- running ---- *)

let run (type a) (module B : Board_store.BACKEND with type t = a) (store : a) request =
  let module S = Board_store.Make (B) in
  let live live name k = match State.Live.resolve live name with Some m -> k m | None -> Error Not_live in
  let store_result r f = match r with Ok v -> Ok (f v) | Error e -> Error (Store e) in
  match request with
  | Get { name; live = l } ->
      live l name (fun m -> store_result (S.get store m) (fun d -> Document.to_json d))
  | Replace { name; document; writer; at; live = l } ->
      live l name (fun m -> store_result (S.replace store m ~document ~writer ~at) Document.to_json)
  | Restore { name; revision; expected; writer; at; live = l } ->
      live l name (fun m -> store_result (S.restore store m ~revision ~expected ~writer ~at) Document.to_json)
  | Transfer { from; into } -> store_result (S.transfer store ~from ~into) (fun b -> `Bool b)
  | Remove identity -> store_result (S.remove store identity) (fun b -> `Bool b)
  | Revisions { name; live = l } ->
      live l name (fun m -> store_result (S.revisions store m) (fun items -> `List (List.map summary_json items)))
  | Revision { revision = None; name = _; live = _ } -> Ok unavailable
  | Revision { name; revision = Some r; live = l } ->
      live l name (fun m ->
          store_result (S.revision store m r) (function Some s -> summary_json s | None -> unavailable))
  | Revision_diff { name = _; before = None; after = _; live = _ }
  | Revision_diff { name = _; before = Some _; after = None; live = _ } -> Ok unavailable
  | Revision_diff { name; before = Some before; after = Some after; live = l } ->
      live l name (fun m -> store_result (S.revision_diff store m ~before ~after) diff_json)
  | Latest_change { name; live = l } ->
      live l name (fun m ->
          store_result (S.latest_change store m) (function Some c -> change_json c | None -> unavailable))
  | Validate document -> Ok (Document.to_json document)

let encode reply =
  match Mesh_jsonl_value.encode ~max_bytes:(32 * 1024 * 1024) (reply_json reply) with
  | Ok text -> Ok text
  | Error _ -> Error Malformed_frame

let handle (type a) (backend : (module Board_store.BACKEND with type t = a)) ~(store : a) frame =
  match decode_request frame with
  | Error (Frame e) -> Error e
  | Error (Argument a) -> encode (Error (Rejected a))
  | Ok request -> encode (run backend store request)

let handle_file ~path frame = handle (module Board_file_backend) ~store:path frame
