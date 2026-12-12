(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Envelope = Mesh_jsonl_rpc_envelope

let version = Envelope.version

module Bounds = struct
  let request_line_bytes = 16 * 1024
  let response_line_bytes = 128 * 1024
  let chunk_bytes = 32 * 1024
  let streams_per_connection = 4
  let streams_per_client = 8
  let connections_per_client = 4
  let connections_total = 16
  let connections_unpaired = 4
  let in_flight_per_connection = 8
  let list_rows = 256
  let stream_queue_bytes = 1024 * 1024
  let connection_queue_bytes = 4 * 1024 * 1024
  let writer_stall_seconds = 10.
  let stop_drain_seconds = 3.
  let hello_seconds = 5.
  let clients = 16
  let grants_per_client = 64
  let pending_pairings = 4
  let pairing_seconds = 120
  let pairing_code_length = 8
  let label_bytes = 64
  let session_name_bytes = 256
  let client_id_bytes = 64
  let secret_length = 43
  let input_bytes = 8 * 1024
  let input_rate_connection = 64 * 1024
  let input_rate_client = 128 * 1024
  let resize_rate_connection = 10
  let resize_rate_client = 20
  let terminal_rows = (2, 1000)
  let terminal_cols = (2, 1000)
  let writers_per_connection = 4
  let writers_per_client = 8
  let writer_idle_seconds = 30.
  let host_ack_seconds = 10.
end

type session = { name : string; created : float }
type right = List | Output | Replay | Input | Resize

let right_to_string = function
  | List -> "list"
  | Output -> "output"
  | Replay -> "replay"
  | Input -> "input"
  | Resize -> "resize"

let right_of_string = function
  | "list" -> Some List
  | "output" -> Some Output
  | "replay" -> Some Replay
  | "input" -> Some Input
  | "resize" -> Some Resize
  | _ -> None

type replay = Snapshot | No_replay
type credential = { client_id : string; secret : string }

let feature_output_admitted = "output.admitted"
let feature_input_send = "input.send"
let feature_terminal_resize = "terminal.resize"

let features =
  [ feature_output_admitted; feature_input_send; feature_terminal_resize ]

let max_features = 16

type document_read = { approval : string; capability : string; target : string; offset : int }
type document_chunk = { bytes : string; total : int; revision : string }
let right_feature = function
  | Input -> Some feature_input_send
  | Resize -> Some feature_terminal_resize
  | List | Output | Replay -> None

type request =
  | Hello of {
      versions : int list;
      client : string;
      credential : credential option;
      features : string list option;
    }
  | Ping
  | Pair_request of { label : string }
  | Sessions_list
  | Sessions_project of session
  | Documents_describe of session * string * string * string list
  | Upload_begin of session * string * string * int
  | Upload_part of session * int * string
  | Upload_commit of session
  | Documents_read of session * document_read
  | Output_open of { session : session; replay : replay }
  | Cancel of { target : Yojson.Safe.t }
  | Input_send of { session : session; data : string }
  | Terminal_resize of { session : session; rows : int; cols : int }

let op_name = function
  | Hello _ -> "hello"
  | Ping -> "ping"
  | Pair_request _ -> "pair.request"
  | Sessions_list -> "sessions.list"
  | Sessions_project _ -> "sessions.project"
  | Documents_describe _ -> "documents.describe"
  | Upload_begin _ -> "uploads.begin"
  | Upload_part _ -> "uploads.part"
  | Upload_commit _ -> "uploads.commit"
  | Documents_read _ -> "documents.read"
  | Output_open _ -> "output.open"
  | Cancel _ -> "cancel"
  | Input_send _ -> "input.send"
  | Terminal_resize _ -> "terminal.resize"

type code =
  | Bad_request
  | Unsupported_version
  | Unknown_op
  | Too_large
  | Internal
  | Unauthenticated
  | Not_paired
  | Not_found
  | Forbidden
  | Revoked
  | Slow_consumer
  | Limit
  | Pair_refused
  | Pair_expired
  | Unavailable
  | Shutting_down
  | Timeout
  | Busy

let all_codes =
  [
    Bad_request;
    Unsupported_version;
    Unknown_op;
    Too_large;
    Internal;
    Unauthenticated;
    Not_paired;
    Not_found;
    Forbidden;
    Revoked;
    Slow_consumer;
    Limit;
    Pair_refused;
    Pair_expired;
    Unavailable;
    Shutting_down;
    Timeout;
    Busy;
  ]

let code_to_string = function
  | Bad_request -> "bad_request"
  | Unsupported_version -> "unsupported_version"
  | Unknown_op -> "unknown_op"
  | Too_large -> "too_large"
  | Internal -> "internal"
  | Unauthenticated -> "unauthenticated"
  | Not_paired -> "not_paired"
  | Not_found -> "not_found"
  | Forbidden -> "forbidden"
  | Revoked -> "revoked"
  | Slow_consumer -> "slow_consumer"
  | Limit -> "limit"
  | Pair_refused -> "pair_refused"
  | Pair_expired -> "pair_expired"
  | Unavailable -> "unavailable"
  | Shutting_down -> "shutting_down"
  | Timeout -> "timeout"
  | Busy -> "busy"

let code_of_string text =
  List.find_opt (fun code -> String.equal (code_to_string code) text) all_codes

let envelope_code = function
  | Bad_request -> Envelope.Bad_request
  | Unsupported_version -> Envelope.Unsupported_version
  | Unknown_op -> Envelope.Unknown_op
  | Too_large -> Envelope.Too_large
  | Internal -> Envelope.Internal
  | other -> Envelope.Code (code_to_string other)

let error code message = { Envelope.code = envelope_code code; message }

(* Field validation. *)

exception Invalid of string
exception Unknown of string
exception Over_bound of string

let invalid format = Printf.ksprintf (fun text -> raise (Invalid text)) format

(* A label or a name is shown to the operator. Refused: C0 and C1 controls
   (U+0085 included) and DEL; every Bidi_Control character of Unicode
   (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), which could
   reorder what the operator reads; the line and paragraph separators
   (U+2028, U+2029), which break a line; and U+FEFF (byte order mark,
   zero-width no-break space). Other invisible or combining characters (a
   zero-width space, a decomposed accent) are accepted. *)
let shown_uchar u =
  let c = Uchar.to_int u in
  not
    (c < 0x20
    || (c >= 0x7f && c <= 0x9f)
    || c = 0x061c || c = 0x200e || c = 0x200f
    || (c >= 0x202a && c <= 0x202e)
    || (c >= 0x2066 && c <= 0x2069)
    || c = 0x2028 || c = 0x2029 || c = 0xfeff)

let shown_text value =
  String.is_valid_utf_8 value
  &&
  let rec from i =
    i >= String.length value
    ||
    let decoded = String.get_utf_8_uchar value i in
    shown_uchar (Uchar.utf_decode_uchar decoded)
    && from (i + Uchar.utf_decode_length decoded)
  in
  from 0

let utf8_text ~maximum value =
  let length = String.length value in
  length > 0 && length <= maximum && shown_text value

let valid_name name = utf8_text ~maximum:Bounds.session_name_bytes name

let valid_session { name; created } =
  valid_name name && Float.is_finite created && created > 0.

let base64url_char = function
  | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '-' | '_' -> true
  | _ -> false

let valid_client_id value =
  let length = String.length value in
  length > 0
  && length <= Bounds.client_id_bytes
  && String.for_all base64url_char value

let valid_secret value =
  String.length value = Bounds.secret_length
  && String.for_all base64url_char value

let reserved = [ "v"; "req"; "op"; "ok"; "error"; "event" ]

(* The fields of an object other than the envelope's, with exactly the
   [required] keys and any of the [optional] ones. *)
let exact ?(optional = []) ~required where fields =
  let own = List.filter (fun (key, _) -> not (List.mem key reserved)) fields in
  List.iter
    (fun (key, _) ->
      if not (List.mem key required || List.mem key optional) then
        invalid "%s: unexpected field %S" where key)
    own;
  List.iter
    (fun key ->
      if not (List.mem_assoc key own) then
        invalid "%s: missing field %S" where key)
    required;
  own

let object_fields where = function
  | `Assoc fields -> fields
  | _ -> invalid "%s must be an object" where

let get key fields = List.assoc key fields

let text ~maximum where = function
  | `String value when utf8_text ~maximum value -> value
  | _ ->
      invalid "%s must be non-empty printable text of at most %d bytes" where
        maximum

let created where = function
  | `Float value when Float.is_finite value && value > 0. -> value
  | `Int value
    when value > 0 && Int64.of_float (float_of_int value) = Int64.of_int value
    ->
      (* An integer the float cannot hold exactly would name another
         incarnation (above 2^53). *)
      float_of_int value
  | _ -> invalid "%s must be a positive number" where

let session_of_json json =
  let fields =
    exact ~required:[ "name"; "created" ] "session"
      (object_fields "session" json)
  in
  let name =
    match get "name" fields with
    | `String name when valid_name name -> name
    | _ ->
        invalid
          "session.name must be a non-empty printable name of at most %d bytes"
          Bounds.session_name_bytes
  in
  { name; created = created "session.created" (get "created" fields) }

let session_to_json { name; created } =
  `Assoc [ ("name", `String name); ("created", `Float created) ]

let credential_of_json json =
  let fields =
    exact ~required:[ "client_id"; "secret" ] "credential"
      (object_fields "credential" json)
  in
  match (get "client_id" fields, get "secret" fields) with
  | `String client_id, `String secret
    when valid_client_id client_id && valid_secret secret ->
      { client_id; secret }
  | _ -> invalid "credential: client_id or secret is malformed"

let credential_to_json { client_id; secret } =
  `Assoc [ ("client_id", `String client_id); ("secret", `String secret) ]

(* A list of at most 16 feature names, each a label of 1 to 64 printable
   bytes. A name this side does not know is kept: the server ignores it. *)
let features_of_json where = function
  | `List items when List.length items <= max_features ->
      List.map (text ~maximum:Bounds.label_bytes where) items
  | _ -> invalid "%s must be a list of at most %d names" where max_features

let features_to_json names = `List (List.map (fun n -> `String n) names)

let document_approval fields =
  let approval = text ~maximum:43 "approval" (get "approval" fields) in
  if String.length approval <> 43
     || not (String.for_all (function 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '_' | '-' -> true | _ -> false) approval)
     || not (String.contains "AEIMQUYcgkosw048" approval.[42])
  then invalid "invalid document approval";
  approval

let decode_fields (request : Envelope.request) =
  let fields = request.fields in
  match request.op with
  | "hello" ->
      let fields =
        exact ~required:[ "versions"; "client" ]
          ~optional:[ "credential"; "features" ]
          "hello" fields
      in
      let versions =
        match get "versions" fields with
        | `List (_ :: _ as items) when List.length items <= 16 ->
            List.map
              (function
                | `Int v when v >= 1 -> v
                | _ -> invalid "hello.versions must hold positive integers")
              items
        | _ -> invalid "hello.versions must be a list of 1 to 16 versions"
      in
      let client =
        text ~maximum:Bounds.label_bytes "hello.client" (get "client" fields)
      in
      let credential =
        Option.map credential_of_json (List.assoc_opt "credential" fields)
      in
      let features =
        Option.map (features_of_json "hello.features")
          (List.assoc_opt "features" fields)
      in
      Hello { versions; client; credential; features }
  | "ping" ->
      ignore (exact ~required:[] "ping" fields);
      Ping
  | "pair.request" ->
      let fields = exact ~required:[ "label" ] "pair.request" fields in
      Pair_request
        {
          label =
            text ~maximum:Bounds.label_bytes "pair.request.label"
              (get "label" fields);
        }
  | "sessions.list" ->
      ignore (exact ~required:[] "sessions.list" fields);
      Sessions_list
  | "uploads.begin" ->
      let fields = exact ~required:[ "session"; "approval"; "name"; "size" ] "uploads.begin" fields in
      let name = text ~maximum:255 "name" (get "name" fields) in
      let size = match get "size" fields with
        | `Int size when size > 0 && size <= 200 * 1024 * 1024 -> size
        | _ -> invalid "invalid upload size"
      in
      Upload_begin (session_of_json (get "session" fields), document_approval fields, name, size)
  | "uploads.part" ->
      let fields = exact ~required:[ "session"; "offset"; "data" ] "uploads.part" fields in
      (match get "offset" fields, get "data" fields with
      | `Int offset, `String encoded when offset >= 0 && offset < 200 * 1024 * 1024 ->
          (match Base64.decode encoded with
          | Ok bytes when bytes <> "" && String.length bytes <= 8192 && Base64.encode_string bytes = encoded ->
              Upload_part (session_of_json (get "session" fields), offset, bytes)
          | _ -> invalid "invalid upload bytes")
      | _ -> invalid "invalid upload part")
  | "uploads.commit" ->
      let fields = exact ~required:[ "session" ] "uploads.commit" fields in
      Upload_commit (session_of_json (get "session" fields))
  | "documents.describe" ->
      let fields = exact ~required:[ "session"; "approval"; "target"; "bases" ] "documents.describe" fields in
      let bases = match get "bases" fields with
        | `List xs when List.length xs <= 8 -> List.map (text ~maximum:4096 "base") xs
        | _ -> invalid "invalid document bases"
      in
      Documents_describe (session_of_json (get "session" fields), document_approval fields,
        text ~maximum:4096 "target" (get "target" fields), bases)
  | "documents.read" ->
      let fields = exact ~required:[ "session"; "approval"; "capability"; "target"; "offset" ] "documents.read" fields in
      let approval = document_approval fields in
      let capability = text ~maximum:128 "capability" (get "capability" fields) in
      let target = text ~maximum:4096 "target" (get "target" fields) in
      let offset = match get "offset" fields with
        | `Int n when n >= 0 && n <= 4194304 && n mod Bounds.chunk_bytes = 0 -> n
        | _ -> invalid "invalid document offset"
      in
      if target.[0] <> '/' then invalid "expected an absolute document target";
      Documents_read (session_of_json (get "session" fields), { approval; capability; target; offset })
  | "sessions.project" ->
      let fields = exact ~required:[ "session" ] "sessions.project" fields in
      Sessions_project (session_of_json (get "session" fields))
  | "output.open" ->
      let fields =
        exact ~required:[ "session"; "replay" ] "output.open" fields
      in
      let replay =
        match get "replay" fields with
        | `String "snapshot" -> Snapshot
        | `String "none" -> No_replay
        | _ -> invalid "output.open.replay must be \"snapshot\" or \"none\""
      in
      Output_open { session = session_of_json (get "session" fields); replay }
  | "cancel" ->
      let fields = exact ~required:[ "target" ] "cancel" fields in
      let target =
        match get "target" fields with
        | (`String _ | `Int _) as target -> target
        | _ -> invalid "cancel.target must be the req of a stream"
      in
      Cancel { target }
  | "input.send" -> (
      let fields = exact ~required:[ "session"; "data" ] "input.send" fields in
      let session = session_of_json (get "session" fields) in
      match get "data" fields with
      | `String encoded -> (
          match Base64.decode encoded with
          | Ok data when data <> "" && String.equal (Base64.encode_string data) encoded ->
              if String.length data > Bounds.input_bytes then
                raise
                  (Over_bound
                     (Printf.sprintf "input.send.data is over %d bytes" Bounds.input_bytes))
              else Input_send { session; data }
          | _ -> invalid "input.send.data must be 1 to %d bytes in base64" Bounds.input_bytes)
      | _ -> invalid "input.send.data must be 1 to %d bytes in base64" Bounds.input_bytes)
  | "terminal.resize" -> (
      let fields =
        exact ~required:[ "session"; "rows"; "cols" ] "terminal.resize" fields
      in
      let session = session_of_json (get "session" fields) in
      let within (low, high) = function
        | `Int n when n >= low && n <= high -> Some n
        | _ -> None
      in
      match
        ( within Bounds.terminal_rows (get "rows" fields),
          within Bounds.terminal_cols (get "cols" fields) )
      with
      | Some rows, Some cols -> Terminal_resize { session; rows; cols }
      | _ ->
          invalid "terminal.resize: rows and cols must be integers from %d to %d"
            (fst Bounds.terminal_rows) (snd Bounds.terminal_rows))
  | op -> raise (Unknown op)

let decode_request (request : Envelope.request) =
  match decode_fields request with
  | value -> Ok value
  | exception Unknown op ->
      Error (error Unknown_op (Printf.sprintf "unknown operation %S" op))
  | exception Invalid text -> Error (error Bad_request text)
  | exception Over_bound text -> Error (error Limit text)

(* The shared envelope keeps the last of repeated keys, as the other JSONL
   peers expect. This contract refuses them instead, at any depth and
   envelope keys included: [{"op":"ping","op":"output.open"}] names no
   operation. *)
(* The significant digits of a JSON number literal, without leading or
   trailing zeros, and the decimal exponent of the first one: "0.0125" is
   ("125", -2), "9.0e15" is ("9", 15). None when every digit is zero. *)
let significant literal =
  let mantissa, exponent =
    match String.index_from_opt (String.lowercase_ascii literal) 0 'e' with
    | Some i ->
        ( String.sub literal 0 i,
          int_of_string_opt
            (let e =
               String.sub literal (i + 1) (String.length literal - i - 1)
             in
             if String.length e > 0 && e.[0] = '+' then
               String.sub e 1 (String.length e - 1)
             else e) )
    | None -> (literal, Some 0)
  in
  match exponent with
  | None -> None
  | Some exponent ->
      let mantissa =
        if String.length mantissa > 0 && mantissa.[0] = '-' then
          String.sub mantissa 1 (String.length mantissa - 1)
        else mantissa
      in
      let point =
        Option.value
          (String.index_opt mantissa '.')
          ~default:(String.length mantissa)
      in
      let digits = String.concat "" (String.split_on_char '.' mantissa) in
      let length = String.length digits in
      let rec first i =
        if i < length && digits.[i] = '0' then first (i + 1) else i
      in
      let rec last i =
        if i > 0 && digits.[i - 1] = '0' then last (i - 1) else i
      in
      let start = first 0 in
      if start = length then None
      else
        let stop = last length in
        Some
          (String.sub digits start (stop - start), exponent + point - start - 1)

(* A number with a fraction or an exponent is read as the nearest double, so
   a literal the double does not hold (9007199254740993.0) would name another
   incarnation, as an integer above 2^53 would. It is accepted only when it
   has at most 17 significant digits and is that double rounded to as many
   digits as it has: what Python, JavaScript and Yojson write for a double,
   shortest form or 17 digits, is. *)
let exact_float_literal literal =
  match (significant literal, float_of_string_opt literal) with
  | Some ((digits, _) as written), Some value
    when String.length digits <= 17 && Float.is_finite value ->
      significant
        (Printf.sprintf "%.*e" (String.length digits - 1) (Float.abs value))
      = Some written
  | _ -> false

let exact_created line =
  match
    Yojson.Raw.from_string (Mesh_jsonl_value.replace_lone_surrogates line)
  with
  | `Assoc fields -> (
      match List.assoc_opt "session" fields with
      | Some (`Assoc session) -> (
          match List.assoc_opt "created" session with
          | Some (`Floatlit literal) -> exact_float_literal literal
          | _ -> true)
      | _ -> true)
  | _ -> true
  | exception _ -> false

(* The shared envelope keeps the last of repeated keys, as the other JSONL
   peers expect. This contract refuses them instead, at any depth and
   envelope keys included: [{"op":"ping","op":"output.open"}] names no
   operation. Text that is not UTF-8 is refused whatever [limits] says: with
   [Drop], a name holding a stray byte would be read as another name. *)
let gated_ops = [ feature_input_send; feature_terminal_resize ]

let decode_request_line ?(enabled = fun _ -> true) limits line =
  let limits = { limits with Mesh_jsonl_value.invalid_utf8 = Reject } in
  match Envelope.decode_request limits line with
  | Error _ as refused -> refused
  | Ok request when List.mem request.op gated_ops && not (enabled request.op) ->
      (* an operation the connection did not turn on is unknown, whatever its
         fields, as it was before it existed (a repeated key aside) *)
      if Result.is_error (Mesh_jsonl_value.decode_no_duplicates limits line) then
        Error (request.req, error Bad_request "a key is given twice")
      else
        Error
          (request.req, error Unknown_op (Printf.sprintf "unknown operation %S" request.op))
  | Ok request -> (
      match Mesh_jsonl_value.decode_no_duplicates limits line with
      | Error _ -> Error (request.req, error Bad_request "a key is given twice")
      | Ok _ -> (
          match decode_request request with
          | Ok (Output_open _ | Sessions_project _ | Documents_describe _ | Documents_read _
              | Upload_begin _ | Upload_part _ | Upload_commit _ | Input_send _ | Terminal_resize _)
            when not (exact_created line) ->
              Error
                ( request.req,
                  error Bad_request
                    "session.created is not a number a double holds exactly" )
          | Ok value -> Ok (request, value)
          | Error problem -> Error (request.req, problem)))

let request_fields = function
  | Hello { versions; client; credential; features } ->
      [
        ("versions", `List (List.map (fun v -> `Int v) versions));
        ("client", `String client);
      ]
      @ Option.fold ~none:[]
          ~some:(fun c -> [ ("credential", credential_to_json c) ])
          credential
      @ Option.fold ~none:[]
          ~some:(fun f -> [ ("features", features_to_json f) ])
          features
  | Ping | Sessions_list -> []
  | Documents_describe (session, approval, target, bases) ->
      [ ("session", session_to_json session); ("approval", `String approval);
        ("target", `String target); ("bases", `List (List.map (fun path -> `String path) bases)) ]
  | Upload_begin (session, approval, name, size) ->
      [ ("session", session_to_json session); ("approval", `String approval);
        ("name", `String name); ("size", `Int size) ]
  | Upload_part (session, offset, bytes) ->
      [ ("session", session_to_json session); ("offset", `Int offset);
        ("data", `String (Base64.encode_string bytes)) ]
  | Upload_commit session -> [ ("session", session_to_json session) ]
  | Documents_read (session, doc) ->
      [ ("session", session_to_json session); ("approval", `String doc.approval);
        ("capability", `String doc.capability);
        ("target", `String doc.target); ("offset", `Int doc.offset) ]
  | Sessions_project session -> [ ("session", session_to_json session) ]
  | Pair_request { label } -> [ ("label", `String label) ]
  | Output_open { session; replay } ->
      [
        ("session", session_to_json session);
        ( "replay",
          `String
            (match replay with Snapshot -> "snapshot" | No_replay -> "none") );
      ]
  | Cancel { target } -> [ ("target", target) ]
  | Input_send { session; data } ->
      [ ("session", session_to_json session); ("data", `String (Base64.encode_string data)) ]
  | Terminal_resize { session; rows; cols } ->
      [ ("session", session_to_json session); ("rows", `Int rows); ("cols", `Int cols) ]

let encode_request ?req request =
  Envelope.request ?req (op_name request) (request_fields request)

type row = { session : session; agent : string option; rights : right list }
type end_reason = Ended | Cancelled

type event =
  | Pair_pending of { code : string; expires_in : int }
  | Output_data of { seq : int; replay : bool; data : string }
  | Output_admitted of { session : session; replay : bool }

type reply =
  | Hello_ok of {
      version : int;
      paired : bool;
      features : string list option;
    }
  | Pong
  | Paired of credential
  | Sessions of row list
  | Projected_row of Yojson.Safe.t
  | Document_link of string * string
  | Upload_offset of int
  | Uploaded of string
  | Document_chunk of document_chunk
  | Output_end of end_reason
  | Cancel_ok
  | Written
  | Resized

let event_name = function
  | Pair_pending _ -> "pair.pending"
  | Output_data _ -> "output.data"
  | Output_admitted _ -> "output.admitted"

let event_fields = function
  | Output_admitted { session; replay } ->
      [ ("session", session_to_json session); ("replay", `Bool replay) ]
  | Pair_pending { code; expires_in } ->
      [ ("code", `String code); ("expires_in", `Int expires_in) ]
  | Output_data { seq; replay; data } ->
      [
        ("seq", `Int seq);
        ("replay", `Bool replay);
        ("data", `String (Base64.encode_string data));
      ]

let encode_event req event =
  Envelope.event req (event_name event) (event_fields event)

let row_to_json { session; agent; rights } =
  `Assoc
    [
      ("name", `String session.name);
      ("created", `Float session.created);
      ("agent", match agent with Some a -> `String a | None -> `Null);
      ("rights", `List (List.map (fun r -> `String (right_to_string r)) rights));
    ]

let reply_fields = function
  | Hello_ok { version; paired; features } ->
      [ ("version", `Int version); ("paired", `Bool paired) ]
      @ Option.fold ~none:[]
          ~some:(fun f -> [ ("features", features_to_json f) ])
          features
  | Pong | Cancel_ok | Written | Resized -> []
  | Paired credential -> [ ("credential", credential_to_json credential) ]
  | Sessions rows -> [ ("sessions", `List (List.map row_to_json rows)) ]
  | Upload_offset n -> [ ("offset", `Int n) ]
  | Uploaded path -> [ ("path", `String path) ]
  | Document_link (url, ext) -> [ ("url", `String url); ("ext", `String ext) ]
  | Document_chunk doc ->
      [ ("data", `String (Base64.encode_string doc.bytes)); ("total", `Int doc.total);
        ("revision", `String doc.revision) ]
  | Projected_row row -> [ ("row", row) ]
  | Output_end reason ->
      [
        ( "reason",
          `String
            (match reason with Ended -> "ended" | Cancelled -> "cancelled") );
      ]

let encode_reply req reply = Envelope.ok req (reply_fields reply)
let encode_error req code message = Envelope.error req (error code message)

type frame = Event of event | Reply of reply | Failure of code * string

let pairing_code_char = function 'A' .. 'Z' | '2' .. '9' -> true | _ -> false

let decode_event ~op name fields =
  match (op, name) with
  | "pair.request", "pair.pending" -> (
      let fields =
        exact ~required:[ "code"; "expires_in" ] "pair.pending" fields
      in
      match (get "code" fields, get "expires_in" fields) with
      | `String code, `Int expires_in
        when String.length code = Bounds.pairing_code_length
             && String.for_all pairing_code_char code
             && expires_in > 0
             && expires_in <= Bounds.pairing_seconds ->
          Pair_pending { code; expires_in }
      | _ -> invalid "pair.pending: malformed code or expiry")
  | "output.open", "output.data" -> (
      let fields =
        exact ~required:[ "seq"; "replay"; "data" ] "output.data" fields
      in
      match (get "seq" fields, get "replay" fields, get "data" fields) with
      | `Int seq, `Bool replay, `String encoded when seq >= 0 -> (
          match Base64.decode encoded with
          | Ok data
            when data <> ""
                 && String.length data <= Bounds.chunk_bytes
                 && String.equal (Base64.encode_string data) encoded ->
              Output_data { seq; replay; data }
          | _ ->
              invalid "output.data: data must be 1 to %d bytes in base64"
                Bounds.chunk_bytes)
      | _ -> invalid "output.data: malformed")
  | "output.open", "output.admitted" -> (
      let fields =
        exact ~required:[ "session"; "replay" ] "output.admitted" fields
      in
      match get "replay" fields with
      | `Bool replay ->
          Output_admitted { session = session_of_json (get "session" fields); replay }
      | _ -> invalid "output.admitted: replay must be a boolean")
  | _ -> invalid "operation %S sends no event %S" op name

let row_of_json json =
  let fields =
    exact
      ~required:[ "name"; "created"; "agent"; "rights" ]
      "row" (object_fields "row" json)
  in
  let session =
    session_of_json
      (`Assoc [ ("name", get "name" fields); ("created", get "created" fields) ])
  in
  let agent =
    match get "agent" fields with
    | `Null -> None
    | `String a when utf8_text ~maximum:Bounds.label_bytes a -> Some a
    | _ -> invalid "row.agent must be null or a short name"
  in
  let rights =
    match get "rights" fields with
    | `List items ->
        List.map
          (function
            | `String r -> (
                match right_of_string r with
                | Some right -> right
                | None -> invalid "row.rights: unknown right %S" r)
            | _ -> invalid "row.rights must hold strings")
          items
    | _ -> invalid "row.rights must be a list"
  in
  if not (List.mem List rights) then invalid "row.rights must include list";
  { session; agent; rights }

let decode_reply ~op fields =
  match op with
  | "hello" -> (
      let fields =
        exact ~required:[ "version"; "paired" ] ~optional:[ "features" ]
          "hello reply" fields
      in
      match (get "version" fields, get "paired" fields) with
      | `Int version, `Bool paired when version >= 1 ->
          let features =
            Option.map
              (features_of_json "hello reply: features")
              (List.assoc_opt "features" fields)
          in
          Hello_ok { version; paired; features }
      | _ -> invalid "hello reply: malformed")
  | "ping" ->
      ignore (exact ~required:[] "ping reply" fields);
      Pong
  | "cancel" ->
      ignore (exact ~required:[] "cancel reply" fields);
      Cancel_ok
  | "input.send" ->
      ignore (exact ~required:[] "input.send reply" fields);
      Written
  | "terminal.resize" ->
      ignore (exact ~required:[] "terminal.resize reply" fields);
      Resized
  | "pair.request" ->
      let fields =
        exact ~required:[ "credential" ] "pair.request reply" fields
      in
      Paired (credential_of_json (get "credential" fields))
  | "sessions.list" -> (
      let fields =
        exact ~required:[ "sessions" ] "sessions.list reply" fields
      in
      match get "sessions" fields with
      | `List rows when List.length rows <= Bounds.list_rows ->
          Sessions (List.map row_of_json rows)
      | _ ->
          invalid
            "sessions.list reply: sessions must be a list of at most %d rows"
            Bounds.list_rows)
  | "uploads.begin" | "uploads.part" ->
      let fields = exact ~required:[ "offset" ] "upload reply" fields in
      (match get "offset" fields with
      | `Int n when n >= 0 && n <= 200 * 1024 * 1024 -> Upload_offset n
      | _ -> invalid "invalid upload offset")
  | "uploads.commit" ->
      let fields = exact ~required:[ "path" ] "upload reply" fields in
      Uploaded (text ~maximum:4096 "path" (get "path" fields))
  | "documents.describe" ->
      let fields = exact ~required:[ "url"; "ext" ] "documents.describe reply" fields in
      Document_link (text ~maximum:12500 "url" (get "url" fields), text ~maximum:16 "ext" (get "ext" fields))
  | "documents.read" ->
      let fields = exact ~required:[ "data"; "total"; "revision" ] "documents.read reply" fields in
      let revision = text ~maximum:128 "revision" (get "revision" fields) in
      (match get "data" fields, get "total" fields with
      | `String encoded, `Int total when total >= 0 && total <= 4194304 ->
          (match Base64.decode encoded with
          | Ok bytes when String.length bytes <= min total Bounds.chunk_bytes
              && (bytes <> "" || total = 0) && Base64.encode_string bytes = encoded ->
              Document_chunk { bytes; total; revision }
          | _ -> invalid "invalid document bytes")
      | _ -> invalid "invalid document chunk")
  | "sessions.project" ->
      let fields = exact ~required:[ "row" ] "sessions.project reply" fields in
      let row = get "row" fields in
      let row_fields = object_fields "sessions.project row" row in
      let required = [ "kind"; "id"; "name"; "created" ] in
      let optional = [ "ready"; "label"; "known_agent"; "pty_capabilities" ] in
      ignore (exact ~required ~optional "sessions.project row" row_fields);
      let name = text ~maximum:Bounds.session_name_bytes "sessions.project row.name"
          (get "name" row_fields) in
      if get "kind" row_fields <> `String "mesh" || get "id" row_fields <> `String name
         || String.length (Yojson.Safe.to_string row) > 8192
      then invalid "sessions.project row: malformed identity or too large";
      ignore (created "sessions.project row.created" (get "created" row_fields));
      (match List.assoc_opt "ready" row_fields with
      | None | Some (`Bool _) -> ()
      | _ -> invalid "sessions.project row.ready must be a boolean");
      List.iter (fun key -> match List.assoc_opt key row_fields with
        | None | Some (`String _) | Some `Null -> ()
        | _ -> invalid "sessions.project row.%s must be text or null" key)
        [ "label"; "known_agent" ];
      (match List.assoc_opt "pty_capabilities" row_fields with
      | None -> ()
      | Some (`List capabilities) when List.for_all (function
            | `String ("acknowledged_input_v1" | "acknowledged_input_v2") -> true
            | _ -> false) capabilities -> ()
      | _ -> invalid "sessions.project row.pty_capabilities malformed");
      Projected_row row
  | "output.open" -> (
      let fields = exact ~required:[ "reason" ] "output.open reply" fields in
      match get "reason" fields with
      | `String "ended" -> Output_end Ended
      | `String "cancelled" -> Output_end Cancelled
      | _ -> invalid "output.open reply: unknown reason")
  | op -> invalid "unknown operation %S" op

let decode_frame ~op (frame : Envelope.frame) =
  try
    match frame with
    | Envelope.Event { name; fields; _ } ->
        Ok (Event (decode_event ~op name fields))
    | Envelope.Final { result = Ok fields; _ } ->
        Ok (Reply (decode_reply ~op fields))
    | Envelope.Final { result = Error { code; message }; _ } -> (
        match code_of_string (Envelope.code_to_string code) with
        | Some code -> Ok (Failure (code, message))
        | None ->
            Error
              ("error code outside the contract: "
              ^ Envelope.code_to_string code))
  with Invalid text -> Error text
