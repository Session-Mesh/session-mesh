(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* One frame per update. Only the foreground runner reads operator commands. *)
module Width = Miaou_helpers.Helpers
open Yojson.Safe.Util

let paint code text = "\027[" ^ code ^ "m" ^ text ^ "\027[0m"
let mint = paint "1;38;5;121"
let ink = paint "1;38;5;255"
let muted = paint "38;5;146"
let key s = paint "1;38;5;16;48;5;121" (" " ^ s ^ " ")
let size = Width.visible_chars_count
let pad n s = s ^ String.make (max 0 (n - size s)) ' '
let line s = print_endline ("  " ^ s)

let header runner =
  line (mint "▰▰" ^ ink "  Session Mesh" ^ muted "  /  " ^ mint runner);
  print_newline ()

let show_qr ~cols ~rows ~labels ~runner data =
  match Qrc.encode data with
  | None -> false
  | Some qr ->
      let n = Qrc.Matrix.w qr in
      let width = n + 8 in
      let height = (width + 1) / 2 in
      let caption =
        [
          mint runner;
          ink (labels "scan");
          muted (labels "private");
          key "code" ^ "  " ^ labels "manual";
          key "h" ^ "  " ^ labels "home";
        ]
      in
      let longest = List.fold_left (fun w s -> max w (size s)) 0 caption in
      let beside = width + longest + 7 < cols in
      if
        width + 2 >= cols
        || longest + 2 >= cols
        || (height + if beside then 3 else 9) > rows
      then false
      else
        (* Preserve four light modules around the matrix on both terminal themes. *)
        let dark x y =
          x >= 0 && x < n && y >= 0 && y < n && Qrc.Matrix.get qr ~x ~y
        in
        for row = 0 to height - 1 do
          let cells = Buffer.create (width * 3) in
          let y = (2 * row) - 4 in
          for x = -4 to n + 3 do
            Buffer.add_string cells
              (match (dark x y, dark x (y + 1)) with
              | true, true -> "█"
              | true, false -> "▀"
              | false, true -> "▄"
              | _ -> " ")
          done;
          let offset = row - ((height / 2) - 4) in
          let side =
            if beside && offset >= 0 && offset mod 2 = 0 then
              Option.value (List.nth_opt caption (offset / 2)) ~default:""
            else ""
          in
          line
            (paint "0;30;107" (Buffer.contents cells)
            ^ if side = "" then "" else "   " ^ side)
        done;
        if not beside then List.iter line caption;
        true

let prompt cols p =
  let items =
    p |> member "details" |> to_list
    |> List.map (fun entry ->
        match to_list entry with
        | [ k; v ] -> (to_string k, to_string v)
        | _ -> invalid_arg "detail")
  in
  let width = List.fold_left (fun w (k, _) -> max w (size k)) 0 items in
  let fingerprint_label = p |> member "fingerprintLabel" |> to_string_option in
  let fingerprint, context =
    List.partition (fun (label, _) -> Some label = fingerprint_label) items
  in
  let detail (k, v) =
      let label = muted (pad width k) in
      (* Never truncate or elide values used for consent. *)
      if width + size v + 5 >= cols then (
        line label;
        line (ink v))
      else line (label ^ "   " ^ ink v)
  in
  List.iter detail context;
  print_newline ();
  let get k = p |> member k |> to_string in
  let buttons = cols >= 44 && member "allowButton" p <> `Null in
  line (ink (get (if buttons then "actionTitle" else "title")));
  (* Keep the comparison and approval together when a short screen scrolls. *)
  List.iter detail fingerprint;
  print_newline ();
  if buttons then (
    let module Button = Miaou_widgets_input.Button_widget in
    let choice = p |> member "choice" |> to_string_option in
    let button action label =
      let focus = choice = Some action in
      let widget = Button.create ~label ~on_click:ignore () in
      let rendered = Button.render widget ~focus in
      if focus then mint ("▸ " ^ rendered) else "  " ^ rendered
    in
    line (button "deny" ("← " ^ get "denyButton") ^ "  "
          ^ button "allow" (get "allowButton" ^ " →"));
    line (muted (get "enterHint"));
    prerr_endline "mesh-consent-buttons-v1");
  line (muted (get "command" ^ "   deny"))

let dashboard ~cols ~rows ~labels ~runner d =
  let get k = d |> member k |> to_string in
  let phase = get "phase" in
  let waiting = phase = "connecting" || phase = "waiting" in
  let field key value =
    if value <> "" then
      line (muted (pad 21 (get key)) ^ "  " ^ ink value)
  in
  header runner;
  line (mint "●  " ^ ink (get "status"));
  print_newline ();
  field "accountLabel" (get "account");
  field "sessionLabel" (get "session");
  field "browserLabel" (get "peer");
  let events = d |> member "history" |> to_list in
  if rows >= 20 && cols >= 44 && events <> [] then (
    print_newline ();
    line (muted (get "activity" ^ "  ────────────────"));
    List.iter (fun e -> line (muted "·  " ^ to_string e)) events);
  print_newline ();
  line
    ((if waiting then key "i" ^ " " ^ get "pair" ^ "    " else "")
    ^ key "quit" ^ " " ^ labels "stop")

let run () =
  let frame = Yojson.Safe.from_string (read_line ()) in
  let cols = frame |> member "cols" |> to_int in
  let rows = frame |> member "rows" |> to_int in
  let text = frame |> member "text" |> to_string in
  let labels k = frame |> member "labels" |> member k |> to_string in
  let runner = frame |> member "runner" |> to_string in
  match (member "dashboard" frame, member "prompt" frame, frame |> member "url" |> to_string_option) with
  | (`Assoc _ as d), _, _ -> dashboard ~cols ~rows ~labels ~runner d
  | _, (`Assoc _ as p), _ ->
      header runner;
      prompt cols p
  | _, _, Some data when show_qr ~cols ~rows ~labels ~runner data -> ()
  | _ ->
      header runner;
      print_string text
