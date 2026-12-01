(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [GET /api/portfolio/diff/{selector}] ([api_portfolio_diff], [Owner]): the
    bounded contextual diff of a directory named by a selector that the native
    listing minted ({!Mesh_project_reads.Portfolio.Store.attach}).

    {b Not bound by [mesh-web].} The selectors come from the listing's round:
    the route moves with {!Front_listing_wiring}, in the step where the front
    becomes the only owner of the listing. Until then only the test server of
    [web/test] binds it.

    {b pre} the store is the one the listing producer attaches selectors with.
    {b post} in [server.py]'s order: a request with a query (one non-empty
    [&]-separated piece, as yarl reads it) is a 404; the PTY host's list is
    asked anew ([ptyhost.request({"op": "list"})]), and a host that cannot be
    reached or does not answer a list is a 404; a selector that is not
    [nonce.mac], forged, expired, or whose session incarnation and directory
    are no longer in that list is a 404 (["404: Not Found"], nothing more);
    otherwise [<install dir>/_opam/bin/gitwright-contextual-diff] runs on the
    directory under {!Mesh_project_reads.Portfolio.run_contextual_diff} (two at
    once, one gate for the route) and its state is the 200 JSON answer, as
    [json.dumps] writes it.
    {b deviation} the child's output is read to its end (bounded by 256 KiB
    and 3 s), where [server.py] reads one chunk of at most 256 KiB + 1 bytes:
    an output written in several pieces is whole here (issue #343). A host
    reply that is not JSON is a 404 here, a 500 in [server.py]. *)

val routes :
  Front_state.t ->
  Mesh_project_reads.Portfolio.Store.t ->
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  install_dir:string ->
  Route_handler.native list
