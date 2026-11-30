(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Demo_scene

let sha256_b64 s = Base64.encode_string (Digestif.SHA256.to_raw_string (Digestif.SHA256.digest_string s))

let lowercase_contains ~sub s =
  let s = String.lowercase_ascii s in
  let n = String.length sub in
  let rec go i = i + n <= String.length s && (String.sub s i n = sub || go (i + 1)) in
  go 0

module Assets = struct
  type t = { js : string; css : string; js_hash : string; css_hash : string }

  let make ~js ~css =
    if lowercase_contains ~sub:"</script" js || lowercase_contains ~sub:"</style" css then Error `Embeds_a_closing_tag
    else Ok { js; css; js_hash = sha256_b64 js; css_hash = sha256_b64 css }

  let read path = try Ok (In_channel.with_open_bin path In_channel.input_all) with Sys_error m -> Error m

  let load ~dir =
    match (read (Filename.concat dir "demo-view.js"), read (Filename.concat dir "demo-view.css")) with
    | Ok js, Ok css -> (
        match make ~js ~css with Ok t -> Ok t | Error `Embeds_a_closing_tag -> Error "Demo rendering resource cannot be embedded")
    | Error m, _ | _, Error m -> Error m
end

let html_escape s =
  let b = Buffer.create (String.length s + 16) in
  String.iter
    (function
      | '&' -> Buffer.add_string b "&amp;"
      | '<' -> Buffer.add_string b "&lt;"
      | '>' -> Buffer.add_string b "&gt;"
      | '"' -> Buffer.add_string b "&quot;"
      | '\'' -> Buffer.add_string b "&#x27;"
      | c -> Buffer.add_char b c)
    s;
  Buffer.contents b

let css =
  "*{box-sizing:border-box}body{margin:0;padding:24px;background:#11151c;color:#e7edf6;font:16px/1.45 system-ui}body.light{background:#f5f7fa;color:#17212e}main{max-width:1100px;margin:auto}h1{font-size:28px;margin:0 0 20px}h2{font-size:22px;margin:0 0 12px}.card{border:1px solid #74809266;border-radius:14px;padding:18px;margin:8px;background:#7894b414}.row{display:flex;gap:12px;flex-wrap:wrap}.row>*{flex:1 1 180px}.column{display:grid;gap:12px}.badge{display:inline-block;background:#68d6a633;border:1px solid #68d6a6;border-radius:99px;padding:4px 10px}.shape{display:grid;place-items:center;min-height:90px;border:2px solid #68d6a6;border-radius:24px;padding:16px;text-align:center}.metric{border:1px solid #74809266;border-radius:10px;padding:12px;margin:8px 0;overflow-wrap:anywhere}.metric-label{font-size:13px;opacity:.75}.metric-value{font-size:28px;font-weight:700;line-height:1.2;margin-top:3px}.status{display:flex;align-items:center;gap:9px;border:1px solid #74809266;border-radius:10px;padding:10px 12px;margin:12px 0;overflow-wrap:anywhere}.status::before{content:\"\";width:10px;height:10px;border-radius:50%;background:#73a7e8;flex:none}.status-success::before{background:#68d6a6}.status-warning::before{background:#f0b95d}.status-danger::before{background:#e77f88}details{border:1px solid #74809266;border-radius:10px;padding:10px 14px;margin:12px 0}summary{cursor:pointer;font-weight:650;padding:4px 0;overflow-wrap:anywhere}details[open]>summary{margin-bottom:10px}.checklist{display:grid;gap:8px;border:1px solid #74809266;border-radius:10px;padding:12px;margin:12px 0}.checklist label{display:flex;gap:9px;align-items:flex-start;overflow-wrap:anywhere}.checklist input{margin-top:4px;accent-color:#68d6a6}.progress{margin:12px 0}.progress-label{display:flex;justify-content:space-between;gap:12px;overflow-wrap:anywhere}.progress-track{height:10px;border-radius:99px;background:#74809266;overflow:hidden;margin-top:5px}.progress-fill{height:100%;background:#68d6a6;border-radius:inherit}p{white-space:pre-wrap;overflow-wrap:anywhere}hr{border:0;border-top:1px solid #74809266;margin:16px 0}header{font-size:12px;opacity:.7;margin-bottom:16px}"

let style_hash = sha256_b64 css

let rec render_node n =
  let kids l = String.concat "" (List.map render_node l) in
  match n with
  | Disclosure { summary; children } -> Printf.sprintf "<details><summary>%s</summary>%s</details>" (html_escape summary) (kids children)
  | Checklist items ->
      let items =
        String.concat ""
          (List.map (fun i -> Printf.sprintf "<label><input type=\"checkbox\"><span>%s</span></label>" (html_escape i)) items)
      in
      Printf.sprintf "<div class=\"checklist\">%s</div>" items
  | Progress { label; value } ->
      let label = html_escape label in
      Printf.sprintf
        "<div class=\"progress\" role=\"progressbar\" aria-label=\"%s\" aria-valuemin=\"0\" aria-valuemax=\"100\" aria-valuenow=\"%d\"><div class=\"progress-label\"><span>%s</span><span>%d%%</span></div><div class=\"progress-track\"><div class=\"progress-fill\" style=\"width:%d%%\"></div></div></div>"
        label value label value value
  | Metric { label; value } ->
      Printf.sprintf "<div class=\"metric\"><div class=\"metric-label\">%s</div><div class=\"metric-value\">%s</div></div>"
        (html_escape label) (html_escape value)
  | Status { label; state } ->
      let s = match state with Info -> "info" | Success -> "success" | Warning -> "warning" | Danger -> "danger" in
      Printf.sprintf "<div class=\"status status-%s\" role=\"status\">%s</div>" s (html_escape label)
  | Card c -> Printf.sprintf "<div class=\"card\">%s</div>" (kids c)
  | Row c -> Printf.sprintf "<div class=\"row\">%s</div>" (kids c)
  | Column c -> Printf.sprintf "<div class=\"column\">%s</div>" (kids c)
  | Divider -> "<hr>"
  | Heading s -> Printf.sprintf "<h2>%s</h2>" (html_escape s)
  | Text s -> Printf.sprintf "<p>%s</p>" (html_escape s)
  | Badge s -> Printf.sprintf "<div class=\"badge\">%s</div>" (html_escape s)
  | Shape s -> Printf.sprintf "<div class=\"shape\">%s</div>" (html_escape s)
  | Gear _ -> (* only in the interactive formats, never rendered by this path *) ""

let render (a : Assets.t) (scene : Demo_scene.t) =
  match scene.body with
  | Interactive { title; _ } ->
      let payload = Base64.encode_string (to_string scene) in
      Printf.sprintf
        "<!doctype html><html lang=en><head><meta charset=utf-8><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>%s</title><style>%s</style></head><body data-mesh-scene=\"%s\"><main id=mesh-demo-root></main><script>%s</script></body></html>"
        (html_escape title) a.css payload a.js
  | Static { title; theme; nodes } ->
      let title = html_escape title in
      Printf.sprintf
        "<!doctype html><html lang=en><head><meta charset=utf-8><title>%s</title><style>%s</style></head><body class=\"%s\"><main><header>Static demo \xc2\xb7 revision %d</header><h1>%s</h1>%s</main></body></html>"
        title css
        (match theme with Dark -> "dark" | Light -> "light")
        (Board_ids.Revision.to_int scene.version)
        title
        (String.concat "" (List.map render_node nodes))

let csp =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; style-src 'sha256-" ^ style_hash
  ^ "'; sandbox; object-src 'none'; navigate-to 'none'"

let frame_sandbox scene = match format scene with Mesh_scene_v0 -> "" | Mesh_scene_v1 | Mesh_scene_v2 -> "allow-scripts"

let frame_sandbox_header scene = match format scene with Mesh_scene_v0 | Mesh_scene_v1 -> Some (frame_sandbox scene) | Mesh_scene_v2 -> None

let csp_for (a : Assets.t) scene =
  match frame_sandbox scene with
  | "" -> csp
  | sandbox ->
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; style-src 'sha256-" ^ a.css_hash
      ^ "'; script-src 'sha256-" ^ a.js_hash ^ "'; sandbox " ^ sandbox
      ^ "; connect-src 'none'; img-src 'none'; font-src 'none'; object-src 'none'; navigate-to 'none'"
