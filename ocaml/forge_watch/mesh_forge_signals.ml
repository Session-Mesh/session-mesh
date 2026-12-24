(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type stream =
  | Head
  | Target
  | Github_approvals
  | Gitlab_approvals
  | Github_workflows
  | Gitlab_pipelines
  | Standalone_ci

type sample = { id : string; value : string; message : string option }

(* A stream omitted from an observation was unavailable. An empty stream
   was read successfully and can establish a quiet baseline. *)
type t = (stream * sample list) list

let streams =
  [
    Head;
    Target;
    Github_approvals;
    Gitlab_approvals;
    Github_workflows;
    Gitlab_pipelines;
    Standalone_ci;
  ]

let name = function
  | Head -> "head"
  | Target -> "target"
  | Github_approvals -> "github-approvals"
  | Gitlab_approvals -> "gitlab-approvals"
  | Github_workflows -> "github-workflows"
  | Gitlab_pipelines -> "gitlab-pipelines"
  | Standalone_ci -> "standalone-ci"

let max_samples = 10_000

let to_json (signals : t) : Yojson.Safe.t =
  `List
    (List.map
       (fun (stream, samples) ->
         `List
           [
             `String (name stream);
             `List
               (List.map
                  (fun { id; value; message } ->
                    `List
                      [
                        `String id;
                        `String value;
                        (match message with
                        | Some text -> `String text
                        | None -> `Null);
                      ])
                  samples);
           ])
       signals)

let of_json (json : Yojson.Safe.t) =
  let ( let* ) = Option.bind in
  let sample = function
    | `List [ `String id; `String value; `String message ] ->
        Some { id; value; message = Some message }
    | `List [ `String id; `String value; `Null ] ->
        Some { id; value; message = None }
    | _ -> None
  in
  let rec samples acc = function
    | [] -> Some (List.rev acc)
    | item :: rest ->
        let* item = sample item in
        samples (item :: acc) rest
  in
  let rec parse acc = function
    | [] -> Some (List.rev acc)
    | `List [ `String label; `List items ] :: rest
      when List.length items <= max_samples ->
        let* stream =
          List.find_opt (fun stream -> name stream = label) streams
        in
        let* items = samples [] items in
        if List.mem_assoc stream acc then None
        else parse ((stream, items) :: acc) rest
    | _ -> None
  in
  match json with `List entries -> parse [] entries | _ -> None
