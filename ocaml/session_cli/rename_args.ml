(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = {
  names : string list;
  session : string option;
  clear : bool;
  folder : string option;
}

type outcome = Parsed of t | Help | Usage_error of string

let usage =
  "usage: mesh-rename [-h] [-s SESSION] [--clear] [--folder FOLDER] [name ...]\n"

let help =
  usage
  ^ "\n\
     mesh-rename \xe2\x80\x94 rename a session-mesh session, or file it in a \
     folder.\n\n\
     positional arguments:\n\
    \  name                  new name\n\n\
     options:\n\
    \  -h, --help            show this help message and exit\n\
    \  -s SESSION, --session SESSION\n\
    \                        mesh session (default: the current one)\n\
    \  --clear               go back to the default name\n\
    \  --folder FOLDER       put it in this folder (\"\": no folder)\n"

(* The five actions, in the order their option strings were added to the parser. *)
type action = Help_action | Session | Clear | Folder

let option_strings =
  [
    ("-h", Help_action);
    ("--help", Help_action);
    ("-s", Session);
    ("--session", Session);
    ("--clear", Clear);
    ("--folder", Folder);
  ]

let action_name = function
  | Help_action -> "-h/--help"
  | Session -> "-s/--session"
  | Clear -> "--clear"
  | Folder -> "--folder"

(* How many arguments the action takes: nargs None is one, a flag none. *)
let takes_value = function
  | Session | Folder -> true
  | Help_action | Clear -> false

exception Stop of outcome

let error message = raise (Stop (Usage_error message))

let action_error action message =
  error ("argument " ^ action_name action ^ ": " ^ message)

type candidate = {
  action : action option;
  option_string : string;
  sep : string option;
  explicit : string option;
}

(* The first code point of a non-empty string, and the rest. *)
let split_first s =
  let n = String.length s in
  let first = Char.code s.[0] in
  let len =
    if first < 0x80 then 1
    else if first < 0xE0 then 2
    else if first < 0xF0 then 3
    else 4
  in
  let len = min len n in
  (String.sub s 0 len, String.sub s len (n - len))

let partition_equal s =
  match String.index_opt s '=' with
  | None -> (s, "", "")
  | Some i ->
      (String.sub s 0 i, "=", String.sub s (i + 1) (String.length s - i - 1))

let negative_number s =
  (* The matcher of Python 3.12, ^-\d+$|^-\d*\.\d+$ ($ also matches before a final newline). *)
  let s =
    if String.ends_with ~suffix:"\n" s then String.sub s 0 (String.length s - 1)
    else s
  in
  let n = String.length s in
  let digits_from i =
    let j = ref i in
    while !j < n && s.[!j] >= '0' && s.[!j] <= '9' do
      incr j
    done;
    !j
  in
  n >= 2
  && s.[0] = '-'
  &&
  let j = digits_from 1 in
  (j > 1 && j = n)
  || j < n
     && s.[j] = '.'
     && digits_from (j + 1) > j + 1
     && digits_from (j + 1) = n

let option_tuples arg =
  let chars_second = arg.[1] = '-' in
  if chars_second then
    let prefix, sep, explicit = partition_equal arg in
    let sep, explicit =
      if sep = "" then (None, None) else (Some sep, Some explicit)
    in
    List.filter_map
      (fun (o, a) ->
        if String.starts_with ~prefix o then
          Some { action = Some a; option_string = o; sep; explicit }
        else None)
      option_strings
  else
    let prefix, sep, explicit = partition_equal arg in
    let sep, explicit =
      if sep = "" then (None, None) else (Some sep, Some explicit)
    in
    let short, _ = split_first (String.sub arg 1 (String.length arg - 1)) in
    let short_prefix = "-" ^ short in
    let short_explicit =
      String.sub arg
        (String.length short_prefix)
        (String.length arg - String.length short_prefix)
    in
    List.filter_map
      (fun (o, a) ->
        if o = short_prefix then
          Some
            {
              action = Some a;
              option_string = o;
              sep = Some "";
              explicit = Some short_explicit;
            }
        else if String.starts_with ~prefix o then
          Some { action = Some a; option_string = o; sep; explicit }
        else None)
      option_strings

(* _parse_optional: None is a positional. *)
let parse_optional arg =
  if arg = "" || arg.[0] <> '-' then None
  else
    match List.assoc_opt arg option_strings with
    | Some a ->
        Some
          [
            {
              action = Some a;
              option_string = arg;
              sep = None;
              explicit = None;
            };
          ]
    | None -> (
        if String.length arg = 1 then None
        else
          let before, sep, after = partition_equal arg in
          match (sep, List.assoc_opt before option_strings) with
          | "=", Some a ->
              Some
                [
                  {
                    action = Some a;
                    option_string = before;
                    sep = Some "=";
                    explicit = Some after;
                  };
                ]
          | _ -> (
              match option_tuples arg with
              | _ :: _ as tuples -> Some tuples
              | [] ->
                  if negative_number arg then None
                  else if String.contains arg ' ' then None
                  else
                    Some
                      [
                        {
                          action = None;
                          option_string = arg;
                          sep = None;
                          explicit = None;
                        };
                      ]))

type state = {
  mutable names : string list option;
  mutable session : string option;
  mutable clear : bool;
  mutable folder : string option;
}

let parse_args args =
  let args = Array.of_list args in
  let n = Array.length args in
  (* The pattern: O option, A argument, - for the first "--". *)
  let pattern = Bytes.make n 'A' in
  let indices = Hashtbl.create 8 in
  let separated = ref false in
  Array.iteri
    (fun i arg ->
      if !separated then ()
      else if arg = "--" then (
        Bytes.set pattern i '-';
        separated := true)
      else
        match parse_optional arg with
        | None -> ()
        | Some tuples ->
            Hashtbl.replace indices i tuples;
            Bytes.set pattern i 'O')
    args;
  let st = { names = None; session = None; clear = false; folder = None } in
  let extras = ref [] in
  let positional_pending = ref true in
  let take action values =
    match action with
    | Help_action -> raise (Stop Help)
    | Clear -> st.clear <- true
    | Session -> st.session <- Some (List.hd values)
    | Folder -> st.folder <- Some (List.hd values)
  in
  let consume_optional start =
    let tuples = Hashtbl.find indices start in
    (match tuples with
    | _ :: _ :: _ ->
        let matches =
          String.concat ", " (List.map (fun c -> c.option_string) tuples)
        in
        error
          (Printf.sprintf "ambiguous option: %s could match %s" args.(start)
             matches)
    | [] | [ _ ] -> ());
    let first = List.hd tuples in
    let planned = ref [] in
    let stop = ref start in
    let rec loop (c : candidate) =
      match c.action with
      | None ->
          extras := args.(start) :: !extras;
          stop := start + 1
      | Some action -> (
          match c.explicit with
          | Some explicit ->
              let count = if takes_value action then 1 else 0 in
              if count = 0 && c.option_string.[1] <> '-' && explicit <> "" then begin
                if (c.sep <> None && c.sep <> Some "") || explicit.[0] = '-'
                then
                  action_error action
                    ("ignored explicit argument "
                    ^ Mesh_python_text.repr explicit);
                planned := (action, []) :: !planned;
                let ch, rest = split_first explicit in
                let next = "-" ^ ch in
                match List.assoc_opt next option_strings with
                | Some next_action ->
                    let sep, explicit =
                      if rest = "" then (None, None)
                      else if rest.[0] = '=' then
                        ( Some "=",
                          Some (String.sub rest 1 (String.length rest - 1)) )
                      else (Some "", Some rest)
                    in
                    loop
                      {
                        action = Some next_action;
                        option_string = next;
                        sep;
                        explicit;
                      }
                | None ->
                    extras := ("-" ^ explicit) :: !extras;
                    stop := start + 1
              end
              else if count = 1 then (
                planned := (action, [ explicit ]) :: !planned;
                stop := start + 1)
              else
                action_error action
                  ("ignored explicit argument " ^ Mesh_python_text.repr explicit)
          | None ->
              let next = start + 1 in
              if takes_value action then begin
                if next < n && Bytes.get pattern next = 'A' then (
                  planned := (action, [ args.(next) ]) :: !planned;
                  stop := next + 1)
                else action_error action "expected one argument"
              end
              else (
                planned := (action, []) :: !planned;
                stop := next))
    in
    loop first;
    List.iter (fun (action, values) -> take action values) (List.rev !planned);
    !stop
  in
  let consume_positionals start =
    if not !positional_pending then start
    else begin
      (* The pattern of nargs "*": the longest run of arguments and the separator. *)
      let stop = ref start in
      while !stop < n && Bytes.get pattern !stop <> 'O' do
        incr stop
      done;
      let count = !stop - start in
      let result_zero_dropped = count = 0 && !stop < n in
      if result_zero_dropped then start
      else begin
        let words = Array.to_list (Array.sub args start count) in
        let has_separator =
          let found = ref false in
          for i = start to !stop - 1 do
            if Bytes.get pattern i = '-' then found := true
          done;
          !found
        in
        let words =
          if has_separator then
            let rec drop = function
              | [] -> []
              | "--" :: rest -> rest
              | w :: rest -> w :: drop rest
            in
            drop words
          else words
        in
        st.names <- Some words;
        positional_pending := false;
        !stop
      end
    end
  in
  let max_option = Hashtbl.fold (fun i _ acc -> max i acc) indices (-1) in
  let start = ref 0 in
  while !start <= max_option do
    let next = ref !start in
    while !next <= max_option && not (Hashtbl.mem indices !next) do
      incr next
    done;
    let continue_loop = ref false in
    if !start <> !next then begin
      let ended = consume_positionals !start in
      if ended > !start then (
        start := ended;
        continue_loop := true)
      else start := ended
    end;
    if not !continue_loop then begin
      if not (Hashtbl.mem indices !start) then begin
        for i = !start to !next - 1 do
          extras := args.(i) :: !extras
        done;
        start := !next
      end;
      start := consume_optional !start
    end
  done;
  let stop = consume_positionals !start in
  for i = stop to n - 1 do
    extras := args.(i) :: !extras
  done;
  match List.rev !extras with
  | [] ->
      ({
         names = Option.value st.names ~default:[];
         session = st.session;
         clear = st.clear;
         folder = st.folder;
       }
        : t)
  | extras -> error ("unrecognized arguments: " ^ String.concat " " extras)

let parse args = try Parsed (parse_args args) with Stop outcome -> outcome
