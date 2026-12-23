(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The route table of the front server: every route of [server.py]'s
    [make_app], in registration order, with its method, path pattern and auth
    class, plus the five public files [auth_mw] lets through under [/static].
    This is the single source of the auth class of a route. A route that is not
    here is not served: {!lookup} answers 404 or 405, after admission, as
    aiohttp does (checked against aiohttp's resolver).

    The class is what [auth_mw] requires, plus [Owner_browser] where the
    handler calls [_require_owner_cookie] before anything that can branch or
    return, directly or through a helper of [server.py] ([/api/update/notes]
    and [/api/update/image] through [_update_notes]). Some handlers check more
    and keep doing it themselves when ported: an Origin check on reads
    ([/ws/{name}], [/api/transcribe/...], [/api/update/...], the account
    routes, the operator switch), [Sec-Fetch-Site] (the same routes but
    [/ws/{name}] and [/api/transcribe/...]), a cookie-only branch inside an
    [Owner] route ([/api/work/v1] writes), the recent-folder record of
    [/api/new] (cookie without [Authorization] only; it never refuses), and
    the elevation of [/api/config] edits.

    Each value's type is what its handler receives, fixed by its class: binding
    [get_api_board_self] to a handler of [owner request] does not compile. *)

val get_login : Auth.unauthenticated Auth.request Route.t
val post_login : Auth.unauthenticated Auth.request Route.t
val post_api_logout : Auth.owner Auth.request Route.t
val post_api_logout_all : Auth.owner Auth.request Route.t
val get_api_transcribe_config : Auth.owner Auth.request Route.t
val post_api_transcribe : Auth.owner Auth.request Route.t
val get_api_transcribe_request_request_id : Auth.owner Auth.request Route.t
val get_api_transcribe_job_id : Auth.owner Auth.request Route.t
val post_api_transcribe_job_id_cancel : Auth.owner Auth.request Route.t
val post_api_transcribe_job_id_settle : Auth.owner Auth.request Route.t
val get_root : Auth.owner Auth.request Route.t
val get_sw_js : Auth.unauthenticated Auth.request Route.t
val get_manifest_webmanifest : Auth.unauthenticated Auth.request Route.t
val get_api_sessions : Auth.owner Auth.request Route.t
val get_api_agent_mail_self_pi_wakes : Auth.agent Auth.request Route.t
val post_api_agent_mail_self_pi_wake_ack : Auth.agent Auth.request Route.t
val get_api_portfolio_diff_selector : Auth.owner Auth.request Route.t
val post_api_event : Auth.agent Auth.request Route.t
val get_api_dirs : Auth.owner Auth.request Route.t
val get_api_pins : Auth.browser_owner Auth.request Route.t
val post_api_pins : Auth.browser_owner Auth.request Route.t
val get_api_workspaces : Auth.browser_owner Auth.request Route.t
val post_api_workspaces : Auth.browser_owner Auth.request Route.t
val post_api_dirs_recent : Auth.browser_owner Auth.request Route.t
val post_api_projects_v1 : Auth.owner Auth.request Route.t
val post_api_work_v1 : Auth.owner Auth.request Route.t
val post_api_projects_artifacts_v1 : Auth.owner Auth.request Route.t
val post_api_projects_issues_v1 : Auth.owner Auth.request Route.t
val post_api_new : Auth.owner Auth.request Route.t
val post_api_adopt : Auth.owner Auth.request Route.t
val post_api_kill_name : Auth.owner Auth.request Route.t
val get_api_board_self : Auth.agent Auth.request Route.t
val put_api_board_self : Auth.agent Auth.request Route.t
val get_api_board_self_revisions : Auth.agent Auth.request Route.t
val get_api_board_self_revision : Auth.agent Auth.request Route.t
val get_api_board_self_revision_diff : Auth.agent Auth.request Route.t
val get_api_board_self_latest_change : Auth.agent Auth.request Route.t
val post_api_board_self_open : Auth.agent Auth.request Route.t
val post_api_board_self_refresh : Auth.agent Auth.request Route.t
val post_api_board_self_revision_restore : Auth.agent Auth.request Route.t
val get_api_agent_mail_self_peers : Auth.agent Auth.request Route.t
val get_api_flow_events : Auth.browser_owner Auth.request Route.t
val get_api_session_artifacts : Auth.browser_owner Auth.request Route.t
val post_api_session_notes : Auth.agent Auth.request Route.t
val post_api_session_project_tools : Auth.browser_owner Auth.request Route.t
val get_api_session_info : Auth.browser_owner Auth.request Route.t
val get_api_agent_mail_self_inbox : Auth.agent Auth.request Route.t
val post_api_agent_mail_self_read : Auth.agent Auth.request Route.t
val post_api_agent_mail_self_send : Auth.agent Auth.request Route.t
val post_api_agent_mail_self_reply : Auth.agent Auth.request Route.t
val post_api_agent_mail_self_ack : Auth.agent Auth.request Route.t
val post_api_forge_watch_self : Auth.agent Auth.request Route.t
val get_api_update_notes : Auth.browser_owner Auth.request Route.t
val get_api_update_image : Auth.browser_owner Auth.request Route.t
val get_api_agent_mail_consent : Auth.browser_owner Auth.request Route.t
val get_api_agent_mail_overview : Auth.browser_owner Auth.request Route.t
val get_api_agent_mail_messages : Auth.browser_owner Auth.request Route.t
val get_api_config : Auth.browser_owner Auth.request Route.t
val post_api_config_elevate : Auth.browser_owner Auth.request Route.t
val post_api_config_elevate_revoke : Auth.browser_owner Auth.request Route.t
val post_api_config_launch : Auth.browser_owner Auth.request Route.t
val post_api_config_launch_options : Auth.browser_owner Auth.request Route.t

val post_api_agent_mail_consent_request_id_decision :
  Auth.browser_owner Auth.request Route.t

val post_api_agent_mail_consent_revoke : Auth.browser_owner Auth.request Route.t
val get_api_accounts_profiles : Auth.browser_owner Auth.request Route.t
val post_api_accounts_profiles_create : Auth.browser_owner Auth.request Route.t

val post_api_accounts_profiles_provision :
  Auth.browser_owner Auth.request Route.t

val get_api_accounts_profiles_provision_inspect :
  Auth.browser_owner Auth.request Route.t

val post_api_accounts_profiles_provision_acknowledge :
  Auth.browser_owner Auth.request Route.t

val get_api_accounts_profiles_provision_receipts :
  Auth.browser_owner Auth.request Route.t

val post_api_accounts_profiles_provision_forget_receipt :
  Auth.browser_owner Auth.request Route.t

val get_api_accounts_consent : Auth.browser_owner Auth.request Route.t

val post_api_accounts_consent_set_global :
  Auth.browser_owner Auth.request Route.t

val post_api_accounts_consent_set_pair : Auth.browser_owner Auth.request Route.t

val post_api_accounts_consent_remove_pair :
  Auth.browser_owner Auth.request Route.t

val post_api_accounts_consent_reset : Auth.browser_owner Auth.request Route.t
val get_api_session_actions_self_request : Auth.agent Auth.request Route.t
val post_api_session_actions_self_request : Auth.agent Auth.request Route.t

val post_api_session_actions_operator_switch :
  Auth.browser_owner Auth.request Route.t

val post_api_session_actions_operator_restart :
  Auth.browser_owner Auth.request Route.t

val get_api_session_actions_operator_switch_request_id :
  Auth.browser_owner Auth.request Route.t

val get_api_session_actions_self_accounts : Auth.agent Auth.request Route.t

val post_api_session_actions_request_id_recover_fence :
  Auth.owner Auth.request Route.t

val post_api_session_actions_request_id_claim : Auth.owner Auth.request Route.t

val post_api_session_actions_request_id_decision :
  Auth.owner Auth.request Route.t

val get_api_demo_scene_self : Auth.agent Auth.request Route.t
val get_api_demo_scene_self_revisions : Auth.agent Auth.request Route.t
val put_api_demo_scene_self : Auth.agent Auth.request Route.t
val post_api_demo_scene_self_open : Auth.agent Auth.request Route.t
val post_api_demo_scene_self_open_named : Auth.agent Auth.request Route.t
val get_api_demo_scene_self_catalog : Auth.agent Auth.request Route.t
val post_api_demo_scene_self_catalog : Auth.agent Auth.request Route.t
val get_api_demo_scene_self_selected : Auth.agent Auth.request Route.t
val put_api_demo_scene_self_selected : Auth.agent Auth.request Route.t
val get_api_demo_scene_self_selected_revisions : Auth.agent Auth.request Route.t
val post_api_demo_scene_self_selected_restore : Auth.agent Auth.request Route.t
val get_api_demo_scene_name_catalog : Auth.owner Auth.request Route.t
val get_api_demo_scene_name_selected : Auth.owner Auth.request Route.t
val get_api_demo_scene_name_selected_revisions : Auth.owner Auth.request Route.t
val post_api_demo_scene_name_selected_restore : Auth.owner Auth.request Route.t
val get_api_demo_scene_name : Auth.owner Auth.request Route.t
val get_demo_scene_name_demo_id_version : Auth.owner Auth.request Route.t
val get_demo_scene_name_version : Auth.owner Auth.request Route.t
val get_api_board_name_revisions : Auth.owner Auth.request Route.t
val get_api_board_name_revision : Auth.owner Auth.request Route.t
val get_api_board_name_revision_diff : Auth.owner Auth.request Route.t
val post_api_board_name_revision_restore : Auth.owner Auth.request Route.t
val get_api_board_name : Auth.owner Auth.request Route.t
val put_api_board_name : Auth.owner Auth.request Route.t
val post_api_organize : Auth.owner Auth.request Route.t
val post_api_restore : Auth.owner Auth.request Route.t
val get_api_restore_rebind : Auth.browser_owner Auth.request Route.t
val post_api_restore_rebind : Auth.browser_owner Auth.request Route.t
val post_api_restore_discard : Auth.owner Auth.request Route.t
val post_api_upload : Auth.owner Auth.request Route.t
val post_api_view : Auth.owner Auth.request Route.t
val post_api_ls : Auth.owner Auth.request Route.t

val post_api_open :
  [ `Owner of Auth.owner Auth.request | `Agent of Auth.agent Auth.request ]
  Route.t

val post_api_external_open : Auth.owner Auth.request Route.t

val post_api_stat :
  [ `Owner of Auth.owner Auth.request | `Agent of Auth.agent Auth.request ]
  Route.t

val get_api_docs : Auth.owner Auth.request Route.t
val get_view_rest : Auth.unauthenticated Auth.request Route.t
val get_viewlib_monaco_rest : Auth.unauthenticated Auth.request Route.t
val get_viewlib_name : Auth.unauthenticated Auth.request Route.t
val get_api_push_key : Auth.owner Auth.request Route.t
val post_api_push_subscribe : Auth.owner Auth.request Route.t
val post_api_push_unsubscribe : Auth.owner Auth.request Route.t
val post_api_push_detail : Auth.owner Auth.request Route.t
val post_api_push_act : Auth.owner Auth.request Route.t
val get_api_history : Auth.owner Auth.request Route.t
val get_api_history_search : Auth.owner Auth.request Route.t
val post_api_history_resume : Auth.owner Auth.request Route.t
val get_api_history_agent_sid : Auth.owner Auth.request Route.t
val delete_api_history_agent_sid : Auth.owner Auth.request Route.t
val get_api_local_clients : Auth.browser_owner Auth.request Route.t
val post_api_local_clients_pairing : Auth.browser_owner Auth.request Route.t
val post_api_local_clients_grant : Auth.browser_owner Auth.request Route.t
val post_api_local_clients_unpair : Auth.browser_owner Auth.request Route.t

val post_api_forge_watch_requests_id_decision : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_grants_id_revoke : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_grants_id_resume : Auth.browser_owner Auth.request Route.t
val get_api_forge_watch_credentials : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_credentials_renew : Auth.browser_owner Auth.request Route.t
val get_api_forge_watch_configuration : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_accounts : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_credentials_replace : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_accounts_default : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_accounts_policy : Auth.browser_owner Auth.request Route.t
val post_api_forge_watch_projects_account : Auth.browser_owner Auth.request Route.t

val native_only : Route.packed list
(** Browser-only routes served by [mesh-web] that the old server did not
    expose, including operator restart, forge watch decisions, workspace profiles
    and the local session extension. They are
    included in {!all} for admission. *)

val get_ws_control_events : Auth.owner Auth.request Route.t
val get_ws_name : Auth.owner Auth.request Route.t
val get_favicon_svg : Auth.unauthenticated Auth.request Route.t
val get_static_login_js : Auth.unauthenticated Auth.request Route.t
val get_static_login_css : Auth.unauthenticated Auth.request Route.t
val get_static_icons_icon_192_png : Auth.unauthenticated Auth.request Route.t
val get_static_icons_icon_512_png : Auth.unauthenticated Auth.request Route.t

val get_static_icons_maskable_512_png :
  Auth.unauthenticated Auth.request Route.t

val static_static : Auth.owner Auth.request Route.t

val all : Route.packed list
(** Every route above, in registration order: the order {!lookup} tries them, as
    aiohttp tries its resources. *)

val static_public_files : string list
(** The paths of [PUBLIC] that are files under [/static] rather than routes of
    their own. *)

type lookup =
  | Found of Route.packed
  | Wrong_method of Http_method.t list
      (** Routes have this path, under these methods only (405). *)
  | No_route  (** No route has this path (404). *)

val lookup : Http_method.t -> Request_target.t -> lookup
(** {post} the first route, in {!all}'s order, whose pattern matches the target
    ({!Route.matches}) and which accepts the method. *)
