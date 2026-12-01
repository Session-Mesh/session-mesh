(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let decode_file bytes =
  if not (String.is_valid_utf_8 bytes) then None
  else begin
    let out = ref [] in
    let previous_cr = ref false in
    let d = Uutf.decoder ~encoding:`UTF_8 (`String bytes) in
    let rec go () =
      match Uutf.decode d with
      | `Uchar u ->
          let c = Uchar.to_int u in
          if !previous_cr then begin
            previous_cr := false;
            if c = 0x0a then () (* "\r\n": the "\n" already written for the "\r" *)
            else if c = 0x0d then (out := Uchar.of_int 0x0a :: !out; previous_cr := true)
            else out := u :: !out
          end
          else if c = 0x0d then (out := Uchar.of_int 0x0a :: !out; previous_cr := true)
          else out := u :: !out;
          go ()
      | `Malformed _ -> go ()
      | `End | `Await -> ()
    in
    go ();
    Some (Array.of_list (List.rev !out))
  end

let is_space c =
  match Uchar.to_int c with
  | 0x09 | 0x0a | 0x0b | 0x0c | 0x0d | 0x1c | 0x1d | 0x1e | 0x1f | 0x20 | 0x85 | 0xa0 | 0x1680 | 0x2028 | 0x2029
  | 0x202f | 0x205f | 0x3000 ->
      true
  | n -> n >= 0x2000 && n <= 0x200a

let split text =
  let n = Array.length text in
  let rec go i start acc =
    if i >= n then List.rev (if start < i then Array.sub text start (i - start) :: acc else acc)
    else if is_space text.(i) then go (i + 1) (i + 1) (if start < i then Array.sub text start (i - start) :: acc else acc)
    else go (i + 1) start acc
  in
  go 0 0 []

(* First code point of each run of ten decimal digits (category Nd, Unicode 15) *)
let digit_runs =
  [| 0x30; 0x660; 0x6f0; 0x7c0; 0x966; 0x9e6; 0xa66; 0xae6; 0xb66; 0xbe6; 0xc66; 0xce6; 0xd66; 0xde6; 0xe50; 0xed0;
     0xf20; 0x1040; 0x1090; 0x17e0; 0x1810; 0x1946; 0x19d0; 0x1a80; 0x1a90; 0x1b50; 0x1bb0; 0x1c40; 0x1c50; 0xa620;
     0xa8d0; 0xa900; 0xa9d0; 0xa9f0; 0xaa50; 0xabf0; 0xff10; 0x104a0; 0x10d30; 0x11066; 0x110f0; 0x11136; 0x111d0;
     0x112f0; 0x11450; 0x114d0; 0x11650; 0x116c0; 0x11730; 0x118e0; 0x11950; 0x11c50; 0x11d50; 0x11da0; 0x11f50;
     0x16a60; 0x16ac0; 0x16b50; 0x1d7ce; 0x1d7d8; 0x1d7e2; 0x1d7ec; 0x1d7f6; 0x1e140; 0x1e2f0; 0x1e4f0; 0x1e950;
     0x1fbf0 |]

let digit_value c =
  let n = Uchar.to_int c in
  let found = ref None in
  Array.iter (fun s -> if n >= s && n < s + 10 then found := Some (n - s)) digit_runs;
  !found

let magnitude_bound = 1 lsl 61

let int_of word =
  let n = Array.length word in
  if n = 0 then None
  else
    let negative = Uchar.to_int word.(0) = Char.code '-' in
    let start = if negative || Uchar.to_int word.(0) = Char.code '+' then 1 else 0 in
    let underscore c = Uchar.to_int c = Char.code '_' in
    let digit_at i = i >= start && i < n && digit_value word.(i) <> None in
    if not (digit_at start && digit_at (n - 1)) then None
    else begin
      let ok = ref true and digits = ref 0 and value = ref 0 in
      for i = start to n - 1 do
        match digit_value word.(i) with
        | Some d ->
            incr digits;
            if !value > (magnitude_bound - 1 - d) / 10 then ok := false else value := (!value * 10) + d
        | None -> if not (underscore word.(i) && digit_at (i - 1) && digit_at (i + 1)) then ok := false
      done;
      if !ok && !digits <= 4300 then Some (if negative then - !value else !value) else None
    end
