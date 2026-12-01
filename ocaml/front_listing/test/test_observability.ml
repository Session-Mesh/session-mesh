(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The cases of tests/test_observability.py over test doubles; the expected
   texts are observability.py's json.dumps(result, separators=(",", ":")) for
   the same inputs. *)

module O = Listing_observability
module P = Mesh_discover.Process_table

let expected_first =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":200.0,"window":{"start":200.0,"end":200.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_second =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":110.0,"observed_at":210.0,"window":{"start":100.0,"end":210.0},"reason":null},"cpu_percent":{"state":"derived","source":"procfs-stat","value":5.0,"observed_at":210.0,"window":{"start":20.0,"end":30.0},"reason":null},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":210.0,"window":{"start":210.0,"end":210.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":210.0,"end":210.0}}}|}

let expected_cached =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":101.0,"observed_at":201.0,"window":{"start":100.0,"end":201.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":200.0,"window":{"start":200.0,"end":200.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":201.0,"end":201.0}}}|}

let expected_nonlive =
  {|{"state":"observed","sessions":[{"name":null,"created":null,"source":"external","agent_type":"claude","lifecycle":"active","last_observed_agent_status":"waiting","time_basis":"unknown","time":null,"metrics":{"observed_duration_seconds":{"state":"unknown","source":"management-lifecycle","value":null,"observed_at":null,"window":null,"reason":"no-lifecycle-window"},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}},{"name":"stopped","created":10.0,"source":"observed-stop","agent_type":"codex","lifecycle":"stopped-observed","last_observed_agent_status":"idle","time_basis":"observed_stopped_at","time":20.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":10.0,"observed_at":20.0,"window":{"start":10.0,"end":20.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}},{"name":"lost","created":10.0,"source":"restart-recovery","agent_type":"codex","lifecycle":"lost-recovery","last_observed_agent_status":"unknown","time_basis":"lost_at","time":20.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":10.0,"observed_at":20.0,"window":{"start":10.0,"end":20.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":30.0,"end":30.0}}}|}

let expected_unlisted =
  {|{"state":"unavailable","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"unavailable","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_changed =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_shell_changed =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":101.0,"observed_at":201.0,"window":{"start":100.0,"end":201.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":201.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":201.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":201.0,"end":201.0}}}|}

let expected_shell_after =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":102.0,"observed_at":202.0,"window":{"start":100.0,"end":202.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":202.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":4096,"observed_at":202.0,"window":{"start":202.0,"end":202.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":202.0,"end":202.0}}}|}

let expected_tick_changed =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":101.0,"observed_at":201.0,"window":{"start":100.0,"end":201.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":201.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":201.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":201.0,"end":201.0}}}|}

let expected_tick_after =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":102.0,"observed_at":202.0,"window":{"start":100.0,"end":202.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":202.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":4096,"observed_at":202.0,"window":{"start":202.0,"end":202.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":202.0,"end":202.0}}}|}

let expected_post_read =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_default_assoc =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":200.0,"window":{"start":200.0,"end":200.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_procfs_fail =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unavailable","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"procfs-unavailable"},"rss_bytes":{"state":"unavailable","source":"procfs-statm","value":null,"observed_at":200.0,"window":null,"reason":"procfs-unavailable"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_replacement =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":110.0,"observed_at":210.0,"window":{"start":100.0,"end":210.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":210.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":210.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":210.0,"end":210.0}}}|}

let expected_canaries =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":200.0,"window":{"start":200.0,"end":200.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_zero =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":110.0,"observed_at":210.0,"window":{"start":100.0,"end":210.0},"reason":null},"cpu_percent":{"state":"derived","source":"procfs-stat","value":0.0,"observed_at":210.0,"window":{"start":20.0,"end":30.0},"reason":null},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":210.0,"window":{"start":210.0,"end":210.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":210.0,"end":210.0}}}|}

let expected_cap_first =
  {|{"name":"s000","created":0.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":0.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":300.0,"observed_at":300.0,"window":{"start":0.0,"end":300.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":300.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":4096,"observed_at":300.0,"window":{"start":300.0,"end":300.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}|}

let expected_cap_last =
  {|{"name":"s200","created":200.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":200.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":300.0,"window":{"start":200.0,"end":300.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":300.0,"window":null,"reason":"sampling-capacity"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":300.0,"window":null,"reason":"sampling-capacity"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}|}

let expected_extra =
  {|{"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}},"state":"observed","sessions":[{"name":"alpha","created":100,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"procfs-stat","value":null,"observed_at":200.0,"window":null,"reason":"first-sample"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":200.0,"window":{"start":200.0,"end":200.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}},"z":1},{"name":"done","created":5,"source":"mesh","lifecycle":"stopped","time":12,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":7,"observed_at":12,"window":{"start":5,"end":12},"reason":null},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}},{"metrics":{"observed_duration_seconds":{"state":"unknown","source":"management-lifecycle","value":null,"observed_at":null,"window":null,"reason":"no-lifecycle-window"},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}},{"name":"neg","created":10,"source":"x","time":3.5,"metrics":{"observed_duration_seconds":{"state":"unknown","source":"management-lifecycle","value":null,"observed_at":null,"window":null,"reason":"no-lifecycle-window"},"cpu_percent":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"rss_bytes":{"state":"unknown","source":"not-current-mesh-agent","value":null,"observed_at":null,"window":null,"reason":"not-live"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"tail":true}|}

let expected_nan =
  {|{"sessions":[],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":null}}|}

let expected_snap_none =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"not-collected"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"not-collected"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_after_none =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":100.0,"observed_at":200.0,"window":{"start":100.0,"end":200.0},"reason":null},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":200.0,"window":null,"reason":"association-changed"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":200.0,"end":200.0}}}|}

let expected_clock_none =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"derived","source":"management-lifecycle","value":110.0,"observed_at":210.0,"window":{"start":100.0,"end":210.0},"reason":null},"cpu_percent":{"state":"unavailable","source":"procfs-stat","value":null,"observed_at":210.0,"window":null,"reason":"procfs-unavailable"},"rss_bytes":{"state":"reported","source":"procfs-statm","value":8192,"observed_at":210.0,"window":{"start":210.0,"end":210.0},"reason":null},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":{"kind":"current-snapshot","start":210.0,"end":210.0}}}|}

let expected_nan_active =
  {|{"state":"observed","sessions":[{"name":"alpha","created":100.0,"source":"mesh","agent_type":"codex","lifecycle":"active","last_observed_agent_status":"busy","time_basis":"created","time":100.0,"metrics":{"observed_duration_seconds":{"state":"unknown","source":"management-lifecycle","value":null,"observed_at":null,"window":null,"reason":"no-lifecycle-window"},"cpu_percent":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":null,"window":null,"reason":"not-collected"},"rss_bytes":{"state":"unknown","source":"not-recognized-agent","value":null,"observed_at":null,"window":null,"reason":"not-collected"},"tokens":{"state":"unavailable","source":"no-approved-adapter","value":null,"observed_at":null,"window":null,"reason":"not-collected"}}}],"observability":{"state":"observed","sampling":{"cadence_seconds":10,"max_tracked_identities":200,"retention":{"mode":"none","persistent":false}},"window":null}}|}

let empty_table = P.of_list []
let snapshot () = Some empty_table

let counted calls f () =
  incr calls;
  f ()

(* next () of a Python iterator *)
let iter values =
  let rest = ref values in
  fun () ->
    match !rest with
    | v :: tail ->
        rest := tail;
        v
    | [] -> failwith "StopIteration"

let forbidden what _ = failwith what

let make ?(process_snapshot = snapshot) ?(association = fun _ _ -> None)
    ?(read_process = fun _ -> None) ?(read_start_ticks = fun _ -> Some 77)
    ?(clock_ticks = fun () -> Some 100) () =
  O.create ~process_snapshot ~association ~read_process ~read_start_ticks
    ~clock_ticks
    ~wall:(fun () -> failwith "no wall clock in tests")
    ~mono:(fun () -> failwith "no monotonic clock in tests")

let codex_of_101 _ sid = if sid = 101 then Some (202, "codex") else None

let reading ?(sid = 101) ?(start_ticks = 77) ?(cpu_ticks = 40)
    ?(rss_bytes = 8192) () =
  Some { O.sid; start_ticks; cpu_ticks; rss_bytes }

let active_row : Yojson.Safe.t =
  `Assoc
    [
      ("name", `String "alpha");
      ("created", `Float 100.0);
      ("source", `String "mesh");
      ("agent_type", `String "codex");
      ("lifecycle", `String "active");
      ("last_observed_agent_status", `String "busy");
      ("time_basis", `String "created");
      ("time", `Float 100.0);
    ]

let raw_row ?(pid = 101) ?(created = `Float 100.0) ?(meta = `Assoc []) () :
    Yojson.Safe.t =
  `Assoc
    [
      ("name", `String "alpha");
      ("created", created);
      ("pid", `Int pid);
      ("cwd", `String "/private/cwd");
      ("activity", `Float 100.0);
      ("attached", `Int 1);
      ("meta", meta);
    ]

let management ?(state = "observed") rows : Yojson.Safe.t =
  `Assoc [ ("state", `String state); ("sessions", `List rows) ]

let enrich ?(raw = [ raw_row () ]) ?(mgmt = management [ active_row ])
    ?(listed = true) c ~now ~mono =
  Yojson.Safe.to_string
    (O.enrich c ~raw ~management:mgmt ~listed ~now:(Some now)
       ~monotonic:(Some mono))

let check_json name expected actual =
  Alcotest.(check string) name expected actual

let check_calls name expected actual =
  Alcotest.(check (list int)) name expected actual

let contains text sub =
  let n = String.length sub in
  let rec go i =
    i + n <= String.length text && (String.sub text i n = sub || go (i + 1))
  in
  go 0

let test_first_sample () =
  let calls = ref [] in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun pid ->
        calls := pid :: !calls;
        reading ())
      ()
  in
  let text = enrich c ~now:200.0 ~mono:20.0 in
  check_calls "reads" [ 202 ] (List.rev !calls);
  check_json "result" expected_first text;
  List.iter
    (fun p -> Alcotest.(check bool) p false (contains text p))
    [ "101"; "202"; "77"; "40"; "/private/cwd" ]

let test_second_sample () =
  let next = iter [ reading (); reading ~cpu_ticks:45 () ] in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> next ())
      ~clock_ticks:(fun () -> Some 10)
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  check_json "result" expected_second (enrich c ~now:210.0 ~mono:30.0)

let test_cache () =
  let calls = ref [] and snapshots = ref 0 in
  let c =
    make
      ~process_snapshot:(counted snapshots snapshot)
      ~association:codex_of_101
      ~read_process:(fun pid ->
        calls := pid :: !calls;
        reading ())
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  let text = enrich c ~now:201.0 ~mono:21.0 in
  check_calls "reads" [ 202 ] !calls;
  Alcotest.(check int) "snapshots" 3 !snapshots;
  check_json "result" expected_cached text

let test_non_live () =
  let row name created source lifecycle status basis time : Yojson.Safe.t =
    `Assoc
      [
        ("name", name);
        ("created", created);
        ("source", `String source);
        ( "agent_type",
          `String (if source = "external" then "claude" else "codex") );
        ("lifecycle", `String lifecycle);
        ("last_observed_agent_status", `String status);
        ("time_basis", `String basis);
        ("time", time);
      ]
  in
  let rows =
    [
      row `Null `Null "external" "active" "waiting" "unknown" `Null;
      row (`String "stopped") (`Float 10.0) "observed-stop" "stopped-observed"
        "idle" "observed_stopped_at" (`Float 20.0);
      row (`String "lost") (`Float 10.0) "restart-recovery" "lost-recovery"
        "unknown" "lost_at" (`Float 20.0);
    ]
  in
  let c =
    make ~process_snapshot:(forbidden "no discovery")
      ~association:(fun _ -> forbidden "no association")
      ~read_process:(forbidden "no procfs") ()
  in
  check_json "result" expected_nonlive
    (enrich c ~raw:[] ~mgmt:(management rows) ~now:30.0 ~mono:30.0)

let test_unlisted () =
  let c =
    make ~process_snapshot:(forbidden "no discovery")
      ~association:(fun _ -> forbidden "no association")
      ~read_process:(forbidden "no procfs") ()
  in
  check_json "result" expected_unlisted
    (enrich c
       ~mgmt:(management ~state:"unavailable" [ active_row ])
       ~listed:false ~now:200.0 ~mono:20.0)

let test_changed_association () =
  let next = iter [ Some (202, "codex"); Some (303, "codex") ] in
  let c =
    make
      ~association:(fun _ _ -> next ())
      ~read_process:(fun _ -> reading ())
      ()
  in
  check_json "result" expected_changed (enrich c ~now:200.0 ~mono:20.0)

let test_shell_pid_replacement () =
  let calls = ref [] in
  let c =
    make
      ~association:(fun _ shell ->
        match shell with
        | 101 -> Some (202, "codex")
        | 102 -> Some (303, "codex")
        | _ -> None)
      ~read_process:(fun pid ->
        calls := pid :: !calls;
        match pid with
        | 202 -> reading ()
        | 303 ->
            reading ~sid:102 ~start_ticks:88 ~cpu_ticks:4 ~rss_bytes:4096 ()
        | _ -> failwith "KeyError")
      ~read_start_ticks:(fun pid ->
        match pid with
        | 101 -> Some 55
        | 102 -> Some 66
        | 202 -> Some 77
        | 303 -> Some 88
        | _ -> failwith "KeyError")
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  let raw = [ raw_row ~pid:102 () ] in
  let changed = enrich c ~raw ~now:201.0 ~mono:21.0 in
  let after = enrich c ~raw ~now:202.0 ~mono:22.0 in
  check_calls "reads" [ 202; 303 ] (List.rev !calls);
  check_json "changed" expected_shell_changed changed;
  check_json "after" expected_shell_after after

let test_same_pid_new_start_tick () =
  let calls = ref [] in
  let next_reading =
    iter [ reading (); reading ~start_ticks:78 ~cpu_ticks:4 ~rss_bytes:4096 () ]
  in
  let next_ticks =
    iter (List.map Option.some [ 11; 77; 11; 77; 11; 78; 11; 78; 11; 78 ])
  in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun pid ->
        calls := pid :: !calls;
        next_reading ())
      ~read_start_ticks:(fun _ -> next_ticks ())
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  let changed = enrich c ~now:201.0 ~mono:21.0 in
  let after = enrich c ~now:202.0 ~mono:22.0 in
  check_calls "reads" [ 202; 202 ] !calls;
  check_json "changed" expected_tick_changed changed;
  check_json "after" expected_tick_after after

let test_post_read_start_tick () =
  let next_ticks = iter (List.map Option.some [ 11; 77; 11; 78 ]) in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> reading ())
      ~read_start_ticks:(fun _ -> next_ticks ())
      ()
  in
  check_json "result" expected_post_read (enrich c ~now:200.0 ~mono:20.0)

let stat comm ppid : P.stat =
  { comm; state = "S"; ppid; pgrp = 101; sid = 101; tty_nr = 0; tpgid = 101 }

let test_default_association () =
  let table =
    P.of_list
      [ (101, stat "bash" 1); (202, stat "codex" 101); (303, stat "node" 101) ]
  in
  let c =
    make
      ~process_snapshot:(fun () -> Some table)
      ~association:(O.memoized_session_agent ())
      ~read_process:(fun _ -> reading ())
      ()
  in
  check_json "result" expected_default_assoc (enrich c ~now:200.0 ~mono:20.0)

let test_comm_only_rules () =
  let st ?(pgrp = 101) ?(sid = 101) ?(tpgid = 101) comm ppid : P.stat =
    { comm; state = "S"; ppid; pgrp; sid; tty_nr = 0; tpgid }
  in
  let table =
    P.of_list
      [
        (101, st "bash" 1 ~tpgid:400);
        (300, st "codex" 101);
        (301, st "codex" 300);
        (400, st "claude" 101 ~pgrp:400);
        (500, st "claude" 1 ~sid:500);
      ]
  in
  let found = Alcotest.(check (option (pair int string))) in
  found "foreground group first"
    (Some (400, "claude"))
    (O.comm_only_session_agent table 101);
  found "not a leader" None (O.comm_only_session_agent table 300);
  found "absent" None (O.comm_only_session_agent table 999);
  found "non-positive" None (O.comm_only_session_agent table 0);
  let memo = O.memoized_session_agent () in
  found "memoized" (Some (400, "claude")) (memo table 101);
  found "memoized again" (Some (500, "claude")) (memo table 500);
  let nested =
    P.of_list
      [ (101, st "bash" 1); (300, st "codex" 101); (301, st "codex" 300) ]
  in
  found "outermost" (Some (300, "codex")) (memo nested 101)

let test_procfs_failure_and_replacement () =
  let failure =
    make ~association:codex_of_101 ~read_process:(fun _ -> None) ()
  in
  check_json "failure" expected_procfs_fail
    (enrich failure ~now:200.0 ~mono:20.0);
  let next_reading = iter [ reading () ] in
  let next_ticks = iter (List.map Option.some [ 11; 77; 11; 77; 11; 78 ]) in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> next_reading ())
      ~read_start_ticks:(fun _ -> next_ticks ())
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  check_json "replacement" expected_replacement (enrich c ~now:210.0 ~mono:30.0)

let test_canaries () =
  let meta =
    `Assoc
      [
        ("argv", `String "private argv");
        ("prompt", `String "private prompt");
        ("token", `String "private credential");
      ]
  in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> reading ~start_ticks:222222 ())
      ~read_start_ticks:(fun pid ->
        match pid with
        | 101 -> Some 111111
        | 202 -> Some 222222
        | _ -> failwith "KeyError")
      ()
  in
  let text = enrich c ~raw:[ raw_row ~meta () ] ~now:200.0 ~mono:20.0 in
  check_json "result" expected_canaries text;
  List.iter
    (fun p -> Alcotest.(check bool) p false (contains text p))
    [
      "private argv";
      "private prompt";
      "private credential";
      "101";
      "202";
      "111111";
      "222222";
      "40";
    ]

let test_zero_cpu () =
  let next = iter [ reading (); reading () ] in
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> next ())
      ~clock_ticks:(fun () -> Some 10)
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  check_json "result" expected_zero (enrich c ~now:210.0 ~mono:30.0)

let test_sampling_cap () =
  let calls = ref 0 and snapshots = ref 0 in
  let n = O.max_tracked_identities + 1 in
  let rows =
    List.init n (fun i : Yojson.Safe.t ->
        `Assoc
          [
            ("name", `String (Printf.sprintf "s%03d" i));
            ("created", `Float (Float.of_int i));
            ("source", `String "mesh");
            ("agent_type", `String "codex");
            ("lifecycle", `String "active");
            ("last_observed_agent_status", `String "busy");
            ("time_basis", `String "created");
            ("time", `Float (Float.of_int i));
          ])
  in
  let raw =
    List.init n (fun i : Yojson.Safe.t ->
        `Assoc
          [
            ("name", `String (Printf.sprintf "s%03d" i));
            ("created", `Float (Float.of_int i));
            ("pid", `Int (1000 + i));
            ("cwd", `String "/tmp");
            ("activity", `Float (Float.of_int i));
            ("attached", `Int 0);
            ("meta", `Assoc []);
          ])
  in
  let c =
    make
      ~process_snapshot:(counted snapshots snapshot)
      ~association:(fun _ sid -> Some (sid + 10_000, "codex"))
      ~read_process:(fun pid ->
        incr calls;
        Some
          {
            O.sid = pid - 10_000;
            start_ticks = pid;
            cpu_ticks = 1;
            rss_bytes = 4096;
          })
      ~read_start_ticks:(fun pid -> Some pid)
      ()
  in
  let result =
    O.enrich c ~raw ~management:(management rows) ~listed:true ~now:(Some 300.0)
      ~monotonic:(Some 30.0)
  in
  Alcotest.(check int) "reads" O.max_tracked_identities !calls;
  Alcotest.(check int) "snapshots" 2 !snapshots;
  match result with
  | `Assoc fields -> (
      match List.assoc "sessions" fields with
      | `List sessions ->
          check_json "first" expected_cap_first
            (Yojson.Safe.to_string (List.hd sessions));
          check_json "last" expected_cap_last
            (Yojson.Safe.to_string (List.nth sessions (n - 1)))
      | _ -> Alcotest.fail "sessions")
  | _ -> Alcotest.fail "object"

(* Not in the Python tests: an int created matching a float one, a raw entry
   whose pid is not positive skipped, keys replaced in place, int durations,
   a non-object row, a negative window *)
let test_identity_and_key_order () =
  let c =
    make ~association:codex_of_101 ~read_process:(fun _ -> reading ()) ()
  in
  let mgmt : Yojson.Safe.t =
    `Assoc
      [
        ("observability", `String "old");
        ("state", `String "observed");
        ( "sessions",
          `List
            [
              (match active_row with
              | `Assoc fields ->
                  `Assoc
                    (List.map
                       (fun (k, v) ->
                         if k = "created" then (k, `Int 100) else (k, v))
                       fields
                    @ [ ("metrics", `String "old"); ("z", `Int 1) ])
              | _ -> assert false);
              `Assoc
                [
                  ("name", `String "done");
                  ("created", `Int 5);
                  ("source", `String "mesh");
                  ("lifecycle", `String "stopped");
                  ("time", `Int 12);
                ];
              `Int 7;
              `Assoc
                [
                  ("name", `String "neg");
                  ("created", `Int 10);
                  ("source", `String "x");
                  ("time", `Float 3.5);
                ];
            ] );
        ("tail", `Bool true);
      ]
  in
  let raw =
    [
      `Assoc
        [
          ("name", `String "alpha"); ("created", `Float 100.0); ("pid", `Int 0);
        ];
      raw_row ~created:(`Int 100) ();
    ]
  in
  check_json "result" expected_extra (enrich c ~raw ~mgmt ~now:200.0 ~mono:20.0);
  check_json "not finite now" expected_nan
    (Yojson.Safe.to_string
       (O.enrich c ~raw
          ~management:(`List [ `Int 1 ])
          ~listed:true ~now:(Some Float.nan) ~monotonic:(Some 20.0)))

(* Not in the Python tests: a snapshot that fails before or after the read,
   no clock rate, a non-finite now with an active row *)
let test_failing_effects () =
  let failing () = None in
  let c =
    make ~process_snapshot:failing ~association:codex_of_101
      ~read_process:(fun _ -> reading ())
      ()
  in
  check_json "before" expected_snap_none (enrich c ~now:200.0 ~mono:20.0);
  let calls = ref 0 in
  let c =
    make
      ~process_snapshot:(fun () ->
        incr calls;
        if !calls > 1 then None else snapshot ())
      ~association:codex_of_101
      ~read_process:(fun _ -> reading ())
      ()
  in
  check_json "after" expected_after_none (enrich c ~now:200.0 ~mono:20.0);
  let c =
    make ~association:codex_of_101
      ~read_process:(fun _ -> reading ())
      ~clock_ticks:(fun () -> None)
      ()
  in
  ignore (enrich c ~now:200.0 ~mono:20.0);
  check_json "no clock rate" expected_clock_none
    (enrich c ~now:210.0 ~mono:30.0);
  let c =
    make ~association:codex_of_101 ~read_process:(fun _ -> reading ()) ()
  in
  check_json "nan now" expected_nan_active (enrich c ~now:Float.nan ~mono:20.0)

(* the real Linux effects on this test process; skipped without /proc *)
let test_proc_self () =
  if not (Sys.file_exists "/proc/self/stat") then Alcotest.skip ();
  let pid = Unix.getpid () in
  Alcotest.(check bool) "page size" true (O.Proc.page_size () <> None);
  Alcotest.(check bool) "clock ticks" true (O.Proc.clock_ticks () <> None);
  Alcotest.(check bool) "start ticks" true (O.Proc.read_start_ticks pid <> None);
  (match O.Proc.read_process pid with
  | Some r -> Alcotest.(check bool) "rss" true (r.O.rss_bytes > 0)
  | None -> Alcotest.fail "read_process");
  match O.Proc.snapshot () with
  | Some table ->
      Alcotest.(check bool) "self listed" true (P.find table pid <> None)
  | None -> Alcotest.fail "snapshot"

let () =
  let tc name f = Alcotest.test_case name `Quick f in
  Alcotest.run "observability"
    [
      ( "enrich",
        [
          tc "first sample reports rss, not cpu" test_first_sample;
          tc "second sample derives cpu" test_second_sample;
          tc "refresh inside cadence reuses cache" test_cache;
          tc "non-live rows read nothing" test_non_live;
          tc "unlisted reads nothing" test_unlisted;
          tc "changed association discards the read" test_changed_association;
          tc "shell pid replacement" test_shell_pid_replacement;
          tc "same pid, new start tick" test_same_pid_new_start_tick;
          tc "post-read start tick change" test_post_read_start_tick;
          tc "default association by comm" test_default_association;
          tc "procfs failure and replacement"
            test_procfs_failure_and_replacement;
          tc "canaries never reach the projection" test_canaries;
          tc "zero cpu is a measurement" test_zero_cpu;
          tc "sampling cap" test_sampling_cap;
          tc "int/float identity and key order" test_identity_and_key_order;
          tc "failing effects" test_failing_effects;
        ] );
      ("association", [ tc "comm-only rules" test_comm_only_rules ]);
      ("proc", [ tc "this process" test_proc_self ]);
    ]
