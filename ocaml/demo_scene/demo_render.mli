(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Rendering of a scene to the page the frame shows, with the content security
    policy and sandbox flags of its format ([render], [csp], [csp_for] and
    [frame_sandbox] of [demo_scene.py]). *)

(** The host-owned viewer ([static/demo-view.js] and [.css]) that the
    interactive formats embed, and the hashes the policy pins. *)
module Assets : sig
  type t

  val make : js:string -> css:string -> (t, [ `Embeds_a_closing_tag ]) result
  (** Refuses a script containing [</script] or a style containing [</style]
      (any case), which would end the element that holds it. *)

  val load : dir:string -> (t, string) result
  (** Reads [demo-view.js] and [demo-view.css] in [dir]. *)
end

val render : Assets.t -> Demo_scene.t -> string
val csp : string
(** The policy of the static format: no script. *)

val csp_for : Assets.t -> Demo_scene.t -> string
val frame_sandbox : Demo_scene.t -> string
(** ["allow-scripts"] for the interactive formats, [""] for the static one. *)

val frame_sandbox_header : Demo_scene.format -> string option
(** The [X-Mesh-Frame-Sandbox] value of the JSON responses: Python sends it for
    [mesh-scene-v0] and [mesh-scene-v1] only, not for [mesh-scene-v2]. *)

val html_escape : string -> string
(** [html.escape(s, quote=True)]. *)
