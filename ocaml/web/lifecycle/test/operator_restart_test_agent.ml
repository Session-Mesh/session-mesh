(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* Keep the inherited rollout descriptor open and the agent's argv visible to discovery. *)
let () =
  (* In the failed-resume fixture the launch arguments are visible, but the
     conversation has not been opened (for instance during an update prompt). *)
  Unix.sleep (if Sys.getenv_opt "MESH_TEST_RESTART_EXIT_EARLY" = Some "1" then 3 else 300)
