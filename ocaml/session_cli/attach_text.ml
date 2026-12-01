(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type command = Help | List_sessions | Attach of string | New_session

let command_of_args = function
  | [] -> New_session
  | ("-h" | "--help") :: _ -> Help
  | "-l" :: _ -> List_sessions
  | name :: _ -> Attach name

let help =
  "mesh-attach \xe2\x80\x94 use a session-mesh terminal from any local \
   terminal.\n\n\
  \  mesh-attach            new mesh session in the current directory, attached\n\
  \  mesh-attach NAME       attach to an existing mesh session\n\
  \  mesh-attach -l         list mesh sessions\n\n\
   The session lives in ptyhost, not in this terminal: closing the window only\n\
   detaches (the session stays in the mesh, also reachable from the browser);\n\
   `exit` in the shell ends it. Browser and terminal can be attached together;\n\
   the size follows whichever resized last."

let reset_modes =
  "\x1b7\x1b[?1049l\x1b8\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1l\x1b>\x1b[>4;0m\x1b[<u\x1b[?25h"

let lost_status = 3
let name_taken = "Name already taken"

type start_hint = Systemd | Launchd of { uid : int }

let start_hint_of_platform platform ~uid =
  match platform with
  | Mesh_platform.Macos -> Launchd { uid }
  | Mesh_platform.Linux | Mesh_platform.Other _ -> Systemd

let start_hint_text = function
  | Systemd -> "systemctl --user start session-mesh-pty"
  | Launchd { uid } ->
      let label = "io.session-mesh.pty" in
      Printf.sprintf
        "launchctl kickstart gui/%d/%s, or, installed without a graphical \
         login, launchctl bootstrap user/%d ~/Library/LaunchAgents/%s.plist \
         (if the job is not loaded) then launchctl kickstart user/%d/%s, or \
         sudo launchctl kickstart system/%s for boot-time daemons; rerunning \
         install.sh also works"
        uid label uid label uid label label

let sanitise base =
  let buffer = Buffer.create (String.length base) in
  let in_run = ref false in
  String.iter
    (fun c ->
      match c with
      | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' ->
          Buffer.add_char buffer c;
          in_run := false
      | _ ->
          if not !in_run then Buffer.add_char buffer '-';
          in_run := true)
    base;
  let s = Buffer.contents buffer in
  let n = String.length s in
  let first = ref 0 and last = ref n in
  while !first < n && s.[!first] = '-' do
    incr first
  done;
  while !last > !first && s.[!last - 1] = '-' do
    decr last
  done;
  let trimmed = String.sub s !first (!last - !first) in
  let trimmed =
    if String.length trimmed > 32 then String.sub trimmed 0 32 else trimmed
  in
  if trimmed = "" then "term" else trimmed

let unique_name ~taken base =
  let base = sanitise base in
  let rec go name i =
    if List.mem name taken then go (Printf.sprintf "%s-%d" base i) (i + 1)
    else name
  in
  go base 2

let base_name ~cwd =
  let last =
    match String.rindex_opt cwd '/' with
    | None -> cwd
    | Some i -> String.sub cwd (i + 1) (String.length cwd - i - 1)
  in
  (if last = "" then "home" else last) ^ "-term"

type row = {
  name : string;
  cwd : string;
  attached : string;
  label : string option;
  folder : string option;
}

let code_points s =
  let n = ref 0 in
  String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
  !n

let replace_all ~sub ~by s =
  if sub = "" then s
  else
    let buffer = Buffer.create (String.length s) in
    let n = String.length s and k = String.length sub in
    let i = ref 0 in
    while !i < n do
      if !i + k <= n && String.sub s !i k = sub then (
        Buffer.add_string buffer by;
        i := !i + k)
      else (
        Buffer.add_char buffer s.[!i];
        incr i)
    done;
    Buffer.contents buffer

(* str.rstrip(): Unicode whitespace at the end. *)
let rstrip s =
  let n = String.length s in
  let rec back stop =
    if stop = 0 then 0
    else begin
      let start = ref (stop - 1) in
      while !start > 0 && Char.code s.[!start] land 0xC0 = 0x80 do
        decr start
      done;
      let cp =
        Uchar.to_int (Uchar.utf_decode_uchar (String.get_utf_8_uchar s !start))
      in
      if Mesh_python_text.is_unicode_space cp then back !start else stop
    end
  in
  String.sub s 0 (back n)

let list_line ~home row =
  let extra =
    [
      Option.map (fun l -> "\xe2\x80\x9c" ^ l ^ "\xe2\x80\x9d") row.label;
      Option.map (fun f -> "\xf0\x9f\x93\x81 " ^ f) row.folder;
    ]
    |> List.filter_map Fun.id |> String.concat "  "
  in
  let pad = String.make (max 0 (28 - code_points row.name)) ' ' in
  rstrip
    (Printf.sprintf "%s%s %s  (%s attached)  %s" row.name pad
       (replace_all ~sub:home ~by:"~" row.cwd)
       row.attached extra)
