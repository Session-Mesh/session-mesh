(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type message =
  | Text of string
  | Binary of string
  | Ping of string
  | Pong of string
  | Close of Ws_close.received

type event = Message of message | Failed of Ws_close.t

(* The wire opcodes the decoder accepts, decoded once from the header. *)
type data_kind = Text_kind | Binary_kind
type control_kind = Close_kind | Ping_kind | Pong_kind
type frame_kind = Data of data_kind | Continuation | Control of control_kind

let frame_kind = function
  | 0 -> Some Continuation
  | 1 -> Some (Data Text_kind)
  | 2 -> Some (Data Binary_kind)
  | 8 -> Some (Control Close_kind)
  | 9 -> Some (Control Ping_kind)
  | 10 -> Some (Control Pong_kind)
  | _ -> None

(* A data message being assembled across frames. *)
type assembling = { kind : data_kind; buf : Buffer.t; mutable utf8 : Ws_utf8.t }

type target =
  | To_message of { fin : bool }  (** a data frame, into [message] *)
  | To_control of {
      kind : control_kind;
      buf : Buffer.t;
      mutable reason : Ws_utf8.t;
          (** a close frame's reason checked so far, after the code *)
    }

type phase =
  | Header of Buffer.t  (** bytes of the header read so far, at most 14 *)
  | Payload of {
      target : target;
      mask : string;
      mutable remaining : int;
      mutable index : int;  (** position in the payload, for the mask *)
    }
  | Dead

type decoder = {
  max_message : int;
  mutable phase : phase;
  mutable message : assembling option;
}

exception Refuse of Ws_close.t

let decoder ~max_message =
  if max_message < 0 then invalid_arg "Ws_frame.decoder";
  { max_message; phase = Header (Buffer.create 14); message = None }

let failed d = match d.phase with Dead -> true | Header _ | Payload _ -> false

(* How many header bytes are needed, given what is there: 2, then the
   extended length, then the mask. *)
let header_size h =
  if Buffer.length h < 2 then 2
  else
    let len7 = Char.code (Buffer.nth h 1) land 0x7f in
    let ext = match len7 with 126 -> 2 | 127 -> 8 | _ -> 0 in
    2 + ext + 4

(* Checks that need only the first two bytes, done as soon as they are in. *)
let check_start d b0 b1 =
  if b0 land 0x70 <> 0 then raise (Refuse Protocol_error);
  let fin = b0 land 0x80 <> 0 in
  let kind =
    match frame_kind (b0 land 0x0f) with
    | Some k -> k
    | None -> raise (Refuse Protocol_error)
  in
  if b1 land 0x80 = 0 then raise (Refuse Protocol_error);
  let len7 = b1 land 0x7f in
  (match kind with
  | Control _ -> if (not fin) || len7 > 125 then raise (Refuse Protocol_error)
  | Continuation ->
      if Option.is_none d.message then raise (Refuse Protocol_error)
  | Data _ -> if Option.is_some d.message then raise (Refuse Protocol_error));
  (fin, kind)

let declared_length h =
  match Char.code (Buffer.nth h 1) land 0x7f with
  | 126 ->
      let n =
        (Char.code (Buffer.nth h 2) lsl 8) lor Char.code (Buffer.nth h 3)
      in
      if n < 126 then raise (Refuse Protocol_error);
      n
  | 127 ->
      (* A 64-bit length whose most significant bit must be 0 (section 5.2):
         with it set, the frame is malformed, 1002 (aiohttp answers 1009).
         OCaml's int has 63 bits, so a length of 2^62 or more would wrap: it
         is larger than any message bound, so 1009, as aiohttp answers. Below
         2^62 the value is exact. *)
      if Char.code (Buffer.nth h 2) land 0x80 <> 0 then
        raise (Refuse Protocol_error);
      if Char.code (Buffer.nth h 2) land 0x40 <> 0 then
        raise (Refuse Message_too_big);
      let n = ref 0 in
      for i = 2 to 9 do
        n := (!n lsl 8) lor Char.code (Buffer.nth h i)
      done;
      if !n < 0x10000 then raise (Refuse Protocol_error);
      !n
  | n -> n

let buffered d =
  match d.message with Some m -> Buffer.length m.buf | None -> 0

(* The header is complete: check the length, then set up the payload. *)
let start_payload d h =
  let b0 = Char.code (Buffer.nth h 0) and b1 = Char.code (Buffer.nth h 1) in
  let fin, kind = check_start d b0 b1 in
  let len = declared_length h in
  let mask = Buffer.sub h (Buffer.length h - 4) 4 in
  let target =
    match kind with
    | Control kind ->
        To_control { kind; buf = Buffer.create len; reason = Ws_utf8.start }
    | Data _ | Continuation ->
        if len > d.max_message - buffered d then raise (Refuse Message_too_big);
        (match kind with
        | Data k ->
            d.message <-
              Some
                {
                  kind = k;
                  buf = Buffer.create (min len 65536);
                  utf8 = Ws_utf8.start;
                }
        | Continuation | Control _ -> ());
        To_message { fin }
  in
  Payload { target; mask; remaining = len; index = 0 }

let finish_control kind payload =
  match kind with
  | Ping_kind -> Ping payload
  | Pong_kind -> Pong payload
  | Close_kind -> (
      match Ws_close.of_payload payload with
      | Ok r -> Close r
      | Error code -> raise (Refuse code))

(* The current frame's payload is complete. *)
let finish_frame d target out =
  match target with
  | To_control { kind; buf; _ } ->
      Message (finish_control kind (Buffer.contents buf)) :: out
  | To_message { fin = false } -> out
  | To_message { fin = true } -> (
      match d.message with
      | None -> assert false (* set by [start_payload] or checked there *)
      | Some m -> (
          d.message <- None;
          let s = Buffer.contents m.buf in
          match m.kind with
          | Binary_kind -> Message (Binary s) :: out
          | Text_kind ->
              if Ws_utf8.complete m.utf8 then Message (Text s) :: out
              else raise (Refuse Invalid_payload)))

let unmask_into buf mask ~index s ~off ~len =
  for i = 0 to len - 1 do
    let c =
      Char.code (String.unsafe_get s (off + i))
      lxor Char.code (String.unsafe_get mask ((index + i) land 3))
    in
    Buffer.add_char buf (Char.unsafe_chr c)
  done

let take_payload d target mask ~index s ~off ~len =
  match target with
  | To_control c -> (
      let start = Buffer.length c.buf in
      unmask_into c.buf mask ~index s ~off ~len;
      match c.kind with
      | Ping_kind | Pong_kind -> ()
      | Close_kind -> (
          (* the code as soon as its two bytes are in, then the reason byte
             by byte; [finish_control] checks the whole payload again *)
          let now = Buffer.length c.buf in
          (if start < 2 && now >= 2 then
             match Ws_close.of_payload (Buffer.sub c.buf 0 2) with
             | Error code -> raise (Refuse code)
             | Ok _ -> ());
          let from = max start 2 in
          if now > from then
            match
              Ws_utf8.feed c.reason
                (Buffer.sub c.buf from (now - from))
                ~off:0 ~len:(now - from)
            with
            | Ok st -> c.reason <- st
            | Error `Invalid -> raise (Refuse Invalid_payload)))
  | To_message _ -> (
      match d.message with
      | None -> assert false
      | Some m -> (
          let start = Buffer.length m.buf in
          unmask_into m.buf mask ~index s ~off ~len;
          match m.kind with
          | Binary_kind -> ()
          | Text_kind -> (
              let added = Buffer.sub m.buf start len in
              match Ws_utf8.feed m.utf8 added ~off:0 ~len with
              | Ok st -> m.utf8 <- st
              | Error `Invalid -> raise (Refuse Invalid_payload))))

let feed d s ~off ~len =
  if off < 0 || len < 0 || off > String.length s - len then
    invalid_arg "Ws_frame.feed";
  let stop = off + len in
  (* the events completed so far, in reverse order *)
  let out = ref [] in
  let rec step pos =
    match d.phase with
    | Dead -> ()
    | Header h ->
        let need = header_size h - Buffer.length h in
        if need = 0 then (
          d.phase <- start_payload d h;
          step pos)
        else if pos < stop then (
          let n = min need (stop - pos) in
          Buffer.add_substring h s pos n;
          if Buffer.length h = 2 then
            ignore
              (check_start d
                 (Char.code (Buffer.nth h 0))
                 (Char.code (Buffer.nth h 1)));
          step (pos + n))
    | Payload p ->
        if p.remaining = 0 then (
          out := finish_frame d p.target !out;
          d.phase <- Header (Buffer.create 14);
          step pos)
        else if pos < stop then (
          let n = min p.remaining (stop - pos) in
          take_payload d p.target p.mask ~index:p.index s ~off:pos ~len:n;
          p.remaining <- p.remaining - n;
          p.index <- p.index + n;
          step (pos + n))
  in
  (try step off
   with Refuse code ->
     d.phase <- Dead;
     d.message <- None;
     out := Failed code :: !out);
  List.rev !out

module Out = struct
  type data
  type control
  type closing
  type _ t = string

  let encode opcode payload =
    let len = String.length payload in
    let b = Buffer.create (len + 10) in
    Buffer.add_char b (Char.chr (0x80 lor opcode));
    if len < 126 then Buffer.add_char b (Char.chr len)
    else if len < 0x10000 then (
      Buffer.add_char b (Char.chr 126);
      Buffer.add_uint16_be b len)
    else (
      Buffer.add_char b (Char.chr 127);
      Buffer.add_int64_be b (Int64.of_int len));
    Buffer.add_string b payload;
    Buffer.contents b

  let text s = if Ws_utf8.valid s then Ok (encode 1 s) else Error `Invalid_utf8
  let binary s = encode 2 s

  let control opcode s =
    if String.length s <= 125 then Ok (encode opcode s) else Error `Too_long

  let ping = control 9
  let pong = control 10
  let close code = encode 8 (Ws_close.payload code)
  let bytes t = t
  let length = String.length
end
