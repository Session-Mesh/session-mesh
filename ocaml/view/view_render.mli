(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** How [view.py] answers for an authorized, opened document: the served
    type, the frame sandbox, the Content-Security-Policy per kind of file,
    which page or stream [_respond] chooses, the Markdown and diff pages, the
    history bridge's insertion point in framed HTML, and the renderer
    libraries ([/viewlib]). Pure: the reads it needs are given to it. *)

type served_type = private string
(** A Content-Type the view emits. Only {!content_type} and {!plain_text}
    make one, so {!is_inert} is decided on the very type sent. *)

val content_type : string -> served_type
(** [content_type(path)] of a file name: the inert types' table, then
    Python's built-in [mimetypes] table, by lower-cased suffix, else
    [application/octet-stream]. (Python first reads the system's
    [mime.types] too: a type found only there is octet-stream here, never
    an inert type.) *)

val plain_text : served_type
(** [text/plain; charset=utf-8]. *)

val is_inert : served_type -> bool
(** Served without a sandbox: PDF, PNG, JPEG, GIF and WebP only. *)

val frame_sandbox : served_type -> string option
(** [None] for the inert types only; {!sandbox_doc} otherwise. *)

val sandbox_doc : string
(** ["allow-scripts allow-downloads"]: no forms, modals or popups. *)

val csp_active : string
val csp_static : string
val markdown_csp : View_code.Nonce.t -> string

val view_headers : (string * string) list
(** [VIEW_HEADERS], in Python's order. *)

(** {1 The response [_respond] chooses} *)

type request = {
  static : bool;  (** [static] in the query. *)
  source : bool;  (** [source] in the query. *)
  raw : bool;  (** [raw] in the query. *)
  sec_fetch_dest : string option;
  is_get : bool;
  has_range : bool;
}

type body = {
  size : int;  (** [fstat] size of the open descriptor. *)
  head : string Lazy.t;  (** [pread(fd, 8192, 0)]. *)
  prefix : string Lazy.t;  (** [read(DIFF_MAX_BYTES + 1)] from the start. *)
}
(** The reads [_respond] may make; each is forced only where Python reads. *)

type plan =
  | Too_large  (** 404: a static picture over 8 MiB. *)
  | Stream of { served : served_type; csp : string option }
      (** The descriptor's bytes, as they are. *)
  | Markdown_page  (** Read whole; {!markdown_page}, {!markdown_csp}. *)
  | Diff_page of string  (** {!diff_page} of these bytes; {!markdown_csp}. *)
  | Code_page of string  (** Read whole; [View_code.code_page] in this language, [View_code.code_csp]. *)
  | Framed_html of served_type  (** The history bridge inserted ({!history_bridge_offset}), {!csp_active}. *)

val plan : request -> name:string -> body -> plan
(** [_respond] for a file named [name]. *)

val is_navigation : string option -> bool
val is_frame_navigation : request -> bool

(** {1 Pages} *)

val markdown_page : template:string -> name:string -> text:string -> View_code.Nonce.t -> string
val diff_page : template:string -> name:string -> text:string -> View_code.Nonce.t -> string

val history_bridge_offset : string -> int option
(** [_history_bridge_offset] of the first bytes of an HTML file: where the
    bridge goes, or [None] for a UTF-16/32 document (left unchanged). *)

(** {1 Renderer libraries} *)

type viewlib = Own of string | Vendored of string

val viewlib : string -> viewlib option
(** [viewlib(name)]: [Own] files are [static/<name>] ([no-cache]),
    [Vendored] ones [static/vendor/<name>] ([max-age=86400]); anything else
    is 404. *)

val static_max_bytes : int
val md_max_bytes : int
val diff_max_bytes : int
