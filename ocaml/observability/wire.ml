(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let limits = { Mesh_jsonl_value.max_bytes = 64 * 1024 * 1024; max_depth = 128; invalid_utf8 = Mesh_jsonl_value.Reject }
let decode text = Mesh_jsonl_value.decode limits text
let dumps value = Py_json.dumps value
