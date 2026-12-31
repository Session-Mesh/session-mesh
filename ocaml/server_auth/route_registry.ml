(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Route

let get_login =
  make Http_method.Get ~head:true (Parts [ Literal "/login" ]) Auth.Public

let post_login =
  make Http_method.Post ~head:false (Parts [ Literal "/login" ]) Auth.Public

let post_api_logout =
  make Http_method.Post ~head:false (Parts [ Literal "/api/logout" ]) Auth.Owner

let post_api_logout_all =
  make Http_method.Post ~head:false (Parts [ Literal "/api/logout-all" ])
    Auth.Owner

let get_api_transcribe_config =
  make Http_method.Get ~head:true (Parts [ Literal "/api/transcribe/config" ])
    Auth.Owner

let post_api_transcribe =
  make Http_method.Post ~head:false (Parts [ Literal "/api/transcribe" ])
    Auth.Owner

let get_api_transcribe_request_request_id =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/transcribe/request/"; Variable "request_id" ])
    Auth.Owner

let get_api_transcribe_job_id =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/transcribe/"; Variable "job_id" ])
    Auth.Owner

let post_api_transcribe_job_id_cancel =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/transcribe/"; Variable "job_id"; Literal "/cancel" ])
    Auth.Owner

let post_api_transcribe_job_id_settle =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/transcribe/"; Variable "job_id"; Literal "/settle" ])
    Auth.Owner

let get_root =
  make Http_method.Get ~head:true (Parts [ Literal "/" ]) Auth.Owner

let get_sw_js =
  make Http_method.Get ~head:true (Parts [ Literal "/sw.js" ]) Auth.Public

let get_manifest_webmanifest =
  make Http_method.Get ~head:true (Parts [ Literal "/manifest.webmanifest" ])
    Auth.Public

let get_api_sessions =
  make Http_method.Get ~head:true (Parts [ Literal "/api/sessions" ]) Auth.Owner

let get_api_agent_mail_self_pi_wakes =
  make Http_method.Get ~head:false
    (Parts [ Literal "/api/agent-mail/@self/pi-wakes" ]) Auth.Session_token_only

let post_api_agent_mail_self_pi_wake_ack =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/@self/pi-wake-ack" ])
    Auth.Session_token_only

let get_api_portfolio_diff_selector =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/portfolio/diff/"; Variable "selector" ])
    Auth.Owner

let post_api_event =
  make Http_method.Post ~head:false (Parts [ Literal "/api/event" ])
    Auth.Session_token_only

let get_api_dirs =
  make Http_method.Get ~head:true (Parts [ Literal "/api/dirs" ]) Auth.Owner

let get_api_pins =
  make Http_method.Get ~head:true (Parts [ Literal "/api/pins" ]) Auth.Owner_browser

let post_api_pins =
  make Http_method.Post ~head:false (Parts [ Literal "/api/pins" ]) Auth.Owner_browser

let get_api_workspaces =
  make Http_method.Get ~head:true (Parts [ Literal "/api/workspaces" ]) Auth.Owner_browser

let post_api_workspaces =
  make Http_method.Post ~head:false (Parts [ Literal "/api/workspaces" ]) Auth.Owner_browser

let post_api_dirs_recent =
  make Http_method.Post ~head:false (Parts [ Literal "/api/dirs/recent" ])
    Auth.Owner_browser

let post_api_projects_v1 =
  make Http_method.Post ~head:false (Parts [ Literal "/api/projects/v1" ])
    Auth.Owner

let post_api_work_v1 =
  make Http_method.Post ~head:false (Parts [ Literal "/api/work/v1" ])
    Auth.Owner

let post_api_projects_artifacts_v1 =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/projects/artifacts/v1" ]) Auth.Owner

let post_api_projects_issues_v1 =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/projects/issues/v1" ]) Auth.Owner

let post_api_new =
  make Http_method.Post ~head:false (Parts [ Literal "/api/new" ]) Auth.Owner

let post_api_adopt =
  make Http_method.Post ~head:false (Parts [ Literal "/api/adopt" ]) Auth.Owner

let post_api_kill_name =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/kill/"; Variable "name" ])
    Auth.Owner

let get_api_board_self =
  make Http_method.Get ~head:true (Parts [ Literal "/api/board/@self" ])
    Auth.Session_token_only

let put_api_board_self =
  make Http_method.Put ~head:false (Parts [ Literal "/api/board/@self" ])
    Auth.Session_token_only

let get_api_board_self_revisions =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/@self/revisions" ]) Auth.Session_token_only

let get_api_board_self_revision =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/@self/revision" ]) Auth.Session_token_only

let get_api_board_self_revision_diff =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/@self/revision/diff" ]) Auth.Session_token_only

let get_api_board_self_latest_change =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/@self/latest-change" ]) Auth.Session_token_only

let post_api_board_self_open =
  make Http_method.Post ~head:false (Parts [ Literal "/api/board/@self/open" ])
    Auth.Session_token_only

let post_api_board_self_refresh =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/board/@self/refresh" ]) Auth.Session_token_only

let post_api_board_self_revision_restore =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/board/@self/revision/restore" ])
    Auth.Session_token_only

let get_api_agent_mail_self_peers =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/agent-mail/@self/peers" ]) Auth.Session_token_only

let get_api_flow_events =
  make Http_method.Get ~head:true (Parts [ Literal "/api/flow/events" ])
    Auth.Owner_browser

let get_api_session_artifacts =
  make Http_method.Get ~head:true (Parts [ Literal "/api/session-artifacts" ])
    Auth.Owner_browser

let post_api_session_notes =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/session-artifacts/@self/notes" ]) Auth.Session_token_only

let post_api_session_project_tools =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/session-project-tools/v1" ]) Auth.Owner_browser

let get_api_session_info =
  make Http_method.Get ~head:true (Parts [ Literal "/api/session-info" ])
    Auth.Owner_browser

let get_api_agent_mail_self_inbox =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/agent-mail/@self/inbox" ]) Auth.Session_token_only

let post_api_agent_mail_self_read =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/@self/read" ]) Auth.Session_token_only

let post_api_agent_mail_self_send =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/@self/send" ]) Auth.Session_token_only

let post_api_agent_mail_self_reply =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/@self/reply" ]) Auth.Session_token_only

let post_api_agent_mail_self_ack =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/@self/ack" ]) Auth.Session_token_only

let post_api_forge_watch_self =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/@self" ]) Auth.Session_token_only

let get_api_update_notes =
  make Http_method.Get ~head:true (Parts [ Literal "/api/update/notes" ])
    Auth.Owner_browser

let get_api_update_image =
  make Http_method.Get ~head:true (Parts [ Literal "/api/update/image" ])
    Auth.Owner_browser

let get_api_agent_mail_consent =
  make Http_method.Get ~head:true (Parts [ Literal "/api/agent-mail/consent" ])
    Auth.Owner_browser

let get_api_agent_mail_overview =
  make Http_method.Get ~head:true (Parts [ Literal "/api/agent-mail/overview" ])
    Auth.Owner_browser

let get_api_agent_mail_messages =
  make Http_method.Get ~head:true (Parts [ Literal "/api/agent-mail/messages" ])
    Auth.Owner_browser

let get_api_config =
  make Http_method.Get ~head:true (Parts [ Literal "/api/config" ])
    Auth.Owner_browser

let post_api_config_elevate =
  make Http_method.Post ~head:false (Parts [ Literal "/api/config/elevate" ])
    Auth.Owner_browser

let post_api_config_elevate_revoke =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/config/elevate/revoke" ]) Auth.Owner_browser

let post_api_config_launch =
  make Http_method.Post ~head:false (Parts [ Literal "/api/config/launch" ])
    Auth.Owner_browser

let post_api_config_launch_options =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/config/launch-options" ]) Auth.Owner_browser

let post_api_agent_mail_consent_request_id_decision =
  make Http_method.Post ~head:false
    (Parts
       [
         Literal "/api/agent-mail/consent/";
         Variable "request_id";
         Literal "/decision";
       ])
    Auth.Owner_browser

let post_api_agent_mail_consent_revoke =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/agent-mail/consent/revoke" ]) Auth.Owner_browser

let get_api_accounts_profiles =
  make Http_method.Get ~head:true (Parts [ Literal "/api/accounts/profiles" ])
    Auth.Owner_browser

let post_api_accounts_profiles_create =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/profiles/create" ]) Auth.Owner_browser

let post_api_accounts_profiles_provision =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/profiles/provision" ]) Auth.Owner_browser

let get_api_accounts_profiles_provision_inspect =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/accounts/profiles/provision-inspect" ])
    Auth.Owner_browser

let post_api_accounts_profiles_provision_acknowledge =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/profiles/provision-acknowledge" ])
    Auth.Owner_browser

let get_api_accounts_profiles_provision_receipts =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/accounts/profiles/provision-receipts" ])
    Auth.Owner_browser

let post_api_accounts_profiles_provision_forget_receipt =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/profiles/provision-forget-receipt" ])
    Auth.Owner_browser

let get_api_accounts_consent =
  make Http_method.Get ~head:true (Parts [ Literal "/api/accounts/consent" ])
    Auth.Owner_browser

let post_api_accounts_consent_set_global =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/consent/set-global" ]) Auth.Owner_browser

let post_api_accounts_consent_set_pair =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/consent/set-pair" ]) Auth.Owner_browser

let post_api_accounts_consent_remove_pair =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/consent/remove-pair" ]) Auth.Owner_browser

let post_api_accounts_consent_reset =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/accounts/consent/reset" ]) Auth.Owner_browser

let get_api_session_actions_self_request =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/session-actions/@self/request" ])
    Auth.Session_token_only

let post_api_session_actions_self_request =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/session-actions/@self/request" ])
    Auth.Session_token_only

let post_api_session_actions_operator_switch =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/session-actions/operator/switch" ])
    Auth.Owner_browser

let post_api_session_actions_operator_restart =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/session-actions/operator/restart" ])
    Auth.Owner_browser

let get_api_session_actions_operator_switch_request_id =
  make Http_method.Get ~head:true
    (Parts
       [
         Literal "/api/session-actions/operator/switch/"; Variable "request_id";
       ])
    Auth.Owner_browser

let get_api_session_actions_self_accounts =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/session-actions/@self/accounts" ])
    Auth.Session_token_only

let post_api_session_actions_request_id_recover_fence =
  make Http_method.Post ~head:false
    (Parts
       [
         Literal "/api/session-actions/";
         Variable "request_id";
         Literal "/recover-fence";
       ])
    Auth.Owner

let post_api_session_actions_request_id_claim =
  make Http_method.Post ~head:false
    (Parts
       [
         Literal "/api/session-actions/";
         Variable "request_id";
         Literal "/claim";
       ])
    Auth.Owner

let post_api_session_actions_request_id_decision =
  make Http_method.Post ~head:false
    (Parts
       [
         Literal "/api/session-actions/";
         Variable "request_id";
         Literal "/decision";
       ])
    Auth.Owner

let get_api_demo_scene_self =
  make Http_method.Get ~head:true (Parts [ Literal "/api/demo-scene/@self" ])
    Auth.Session_token_only

let get_api_demo_scene_self_revisions =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/@self/revisions" ])
    Auth.Session_token_only

let put_api_demo_scene_self =
  make Http_method.Put ~head:false (Parts [ Literal "/api/demo-scene/@self" ])
    Auth.Session_token_only

let post_api_demo_scene_self_open =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/demo-scene/@self/open" ]) Auth.Session_token_only

let post_api_demo_scene_self_open_named =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/demo-scene/@self/open-named" ])
    Auth.Session_token_only

let get_api_demo_scene_self_catalog =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/@self/catalog" ]) Auth.Session_token_only

let post_api_demo_scene_self_catalog =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/demo-scene/@self/catalog" ]) Auth.Session_token_only

let get_api_demo_scene_self_selected =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/@self/selected" ]) Auth.Session_token_only

let put_api_demo_scene_self_selected =
  make Http_method.Put ~head:false
    (Parts [ Literal "/api/demo-scene/@self/selected" ]) Auth.Session_token_only

let get_api_demo_scene_self_selected_revisions =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/@self/selected/revisions" ])
    Auth.Session_token_only

let post_api_demo_scene_self_selected_restore =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/demo-scene/@self/selected/restore" ])
    Auth.Session_token_only

let get_api_demo_scene_name_catalog =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/"; Variable "name"; Literal "/catalog" ])
    Auth.Owner

let get_api_demo_scene_name_selected =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/"; Variable "name"; Literal "/selected" ])
    Auth.Owner

let get_api_demo_scene_name_selected_revisions =
  make Http_method.Get ~head:true
    (Parts
       [
         Literal "/api/demo-scene/";
         Variable "name";
         Literal "/selected/revisions";
       ])
    Auth.Owner

let post_api_demo_scene_name_selected_restore =
  make Http_method.Post ~head:false
    (Parts
       [
         Literal "/api/demo-scene/";
         Variable "name";
         Literal "/selected/restore";
       ])
    Auth.Owner

let get_api_demo_scene_name =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/demo-scene/"; Variable "name" ])
    Auth.Owner

let get_demo_scene_name_demo_id_version =
  make Http_method.Get ~head:true
    (Parts
       [
         Literal "/demo-scene/";
         Variable "name";
         Literal "/";
         Variable "demo_id";
         Literal "/";
         Variable "version";
       ])
    Auth.Owner

let get_demo_scene_name_version =
  make Http_method.Get ~head:true
    (Parts
       [
         Literal "/demo-scene/";
         Variable "name";
         Literal "/";
         Variable "version";
       ])
    Auth.Owner

let get_api_board_name_revisions =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/"; Variable "name"; Literal "/revisions" ])
    Auth.Owner

let get_api_board_name_revision =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/"; Variable "name"; Literal "/revision" ])
    Auth.Owner

let get_api_board_name_revision_diff =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/"; Variable "name"; Literal "/revision/diff" ])
    Auth.Owner

let post_api_board_name_revision_restore =
  make Http_method.Post ~head:false
    (Parts
       [ Literal "/api/board/"; Variable "name"; Literal "/revision/restore" ])
    Auth.Owner

let get_api_board_name =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/board/"; Variable "name" ])
    Auth.Owner

let put_api_board_name =
  make Http_method.Put ~head:false
    (Parts [ Literal "/api/board/"; Variable "name" ])
    Auth.Owner

let post_api_organize =
  make Http_method.Post ~head:false (Parts [ Literal "/api/organize" ])
    Auth.Owner

let post_api_restore =
  make Http_method.Post ~head:false (Parts [ Literal "/api/restore" ])
    Auth.Owner

let get_api_restore_rebind =
  make Http_method.Get ~head:true (Parts [ Literal "/api/restore/rebind" ])
    Auth.Owner_browser

let post_api_restore_rebind =
  make Http_method.Post ~head:false (Parts [ Literal "/api/restore/rebind" ])
    Auth.Owner_browser

let post_api_restore_discard =
  make Http_method.Post ~head:false (Parts [ Literal "/api/restore/discard" ])
    Auth.Owner

let post_api_upload =
  make Http_method.Post ~head:false (Parts [ Literal "/api/upload" ]) Auth.Owner

let post_api_view =
  make Http_method.Post ~head:false (Parts [ Literal "/api/view" ]) Auth.Owner

let post_api_ls =
  make Http_method.Post ~head:false (Parts [ Literal "/api/ls" ]) Auth.Owner

let post_api_open =
  make Http_method.Post ~head:false (Parts [ Literal "/api/open" ])
    Auth.Owner_or_session_token

let post_api_external_open =
  make Http_method.Post ~head:false (Parts [ Literal "/api/external-open" ])
    Auth.Owner

let post_api_stat =
  make Http_method.Post ~head:false (Parts [ Literal "/api/stat" ])
    Auth.Owner_or_session_token

let get_api_docs =
  make Http_method.Get ~head:true (Parts [ Literal "/api/docs" ]) Auth.Owner

let get_view_rest =
  make Http_method.Get ~head:true
    (Parts [ Literal "/view/"; Rest_any ])
    Auth.Signed_link

let get_viewlib_monaco_rest =
  make Http_method.Get ~head:true
    (Parts [ Literal "/viewlib/monaco/"; Rest_nonempty ])
    Auth.Signed_link

let get_viewlib_name =
  make Http_method.Get ~head:true
    (Parts [ Literal "/viewlib/"; Variable "name" ])
    Auth.Signed_link

let get_api_push_key =
  make Http_method.Get ~head:true (Parts [ Literal "/api/push/key" ]) Auth.Owner

let post_api_push_subscribe =
  make Http_method.Post ~head:false (Parts [ Literal "/api/push/subscribe" ])
    Auth.Owner

let post_api_push_unsubscribe =
  make Http_method.Post ~head:false (Parts [ Literal "/api/push/unsubscribe" ])
    Auth.Owner

let post_api_push_detail =
  make Http_method.Post ~head:false (Parts [ Literal "/api/push/detail" ])
    Auth.Owner

let post_api_push_act =
  make Http_method.Post ~head:false (Parts [ Literal "/api/push/act" ])
    Auth.Owner

let get_api_history =
  make Http_method.Get ~head:true (Parts [ Literal "/api/history" ]) Auth.Owner

let get_api_history_search =
  make Http_method.Get ~head:true (Parts [ Literal "/api/history/search" ])
    Auth.Owner

let post_api_history_resume =
  make Http_method.Post ~head:false (Parts [ Literal "/api/history/resume" ])
    Auth.Owner

let get_api_history_agent_sid =
  make Http_method.Get ~head:true
    (Parts
       [
         Literal "/api/history/"; Variable "agent"; Literal "/"; Variable "sid";
       ])
    Auth.Owner

let delete_api_history_agent_sid =
  make Http_method.Delete ~head:false
    (Parts
       [
         Literal "/api/history/"; Variable "agent"; Literal "/"; Variable "sid";
       ])
    Auth.Owner

(* The operator's side of the local session extension (docs/local-extension.md):
   native routes of mesh-web that server.py never had, cookie only. *)
let get_api_local_clients =
  make Http_method.Get ~head:true (Parts [ Literal "/api/local-clients" ])
    Auth.Owner_browser

let post_api_local_clients_pairing =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/local-clients/pairing" ]) Auth.Owner_browser

let post_api_local_clients_grant =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/local-clients/grant" ]) Auth.Owner_browser

let post_api_local_clients_unpair =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/local-clients/unpair" ]) Auth.Owner_browser

(* The owner's answers to forge watch requests (docs/sessions-api.md). *)
let post_api_forge_watch_requests_id_decision =
  make Http_method.Post ~head:false
    (Parts
       [ Literal "/api/forge-watch/requests/"; Variable "id"; Literal "/decision" ])
    Auth.Owner_browser

let post_api_forge_watch_grants_id_revoke =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/grants/"; Variable "id"; Literal "/revoke" ])
    Auth.Owner_browser

let post_api_forge_watch_grants_id_resume =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/grants/"; Variable "id"; Literal "/resume" ])
    Auth.Owner_browser

let get_api_forge_watch_credentials =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/forge-watch/credentials" ]) Auth.Owner_browser

let post_api_forge_watch_credentials_renew =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/credentials/renew" ]) Auth.Owner_browser

let get_api_forge_watch_configuration =
  make Http_method.Get ~head:true
    (Parts [ Literal "/api/forge-watch/configuration" ]) Auth.Owner_browser

let post_api_forge_watch_accounts =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/accounts" ]) Auth.Owner_browser

let post_api_forge_watch_credentials_replace =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/credentials/replace" ]) Auth.Owner_browser

let post_api_forge_watch_accounts_default =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/accounts/default" ]) Auth.Owner_browser

let post_api_forge_watch_accounts_policy =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/accounts/policy" ]) Auth.Owner_browser

let post_api_forge_watch_projects_account =
  make Http_method.Post ~head:false
    (Parts [ Literal "/api/forge-watch/projects/account" ]) Auth.Owner_browser

let get_ws_control_events =
  make Http_method.Get ~head:false (Parts [ Literal "/ws/control/events" ]) Auth.Owner

let native_only =
  [
    Route.Route get_ws_control_events;
    Route.Route post_api_session_actions_operator_restart;
    Route.Route get_api_session_artifacts;
    Route.Route post_api_session_notes;
    Route.Route post_api_session_project_tools;
    Route.Route get_api_local_clients;
    Route.Route post_api_local_clients_pairing;
    Route.Route post_api_local_clients_grant;
    Route.Route post_api_local_clients_unpair;
    Route.Route post_api_forge_watch_requests_id_decision;
    Route.Route post_api_forge_watch_grants_id_revoke;
    Route.Route post_api_forge_watch_grants_id_resume;
    Route.Route get_api_forge_watch_credentials;
    Route.Route post_api_forge_watch_credentials_renew;
    Route.Route get_api_forge_watch_configuration;
    Route.Route post_api_forge_watch_accounts;
    Route.Route post_api_forge_watch_credentials_replace;
    Route.Route post_api_forge_watch_accounts_default;
    Route.Route post_api_forge_watch_accounts_policy;
    Route.Route post_api_forge_watch_projects_account;
    Route.Route get_api_workspaces;
    Route.Route post_api_workspaces;
  ]

let get_ws_name =
  make Http_method.Get ~head:true
    (Parts [ Literal "/ws/"; Variable "name" ])
    Auth.Owner

let get_favicon_svg =
  make Http_method.Get ~head:true (Parts [ Literal "/favicon.svg" ]) Auth.Public

let get_static_login_js =
  make Http_method.Get ~head:true (Parts [ Literal "/static/login.js" ])
    Auth.Public

let get_static_login_css =
  make Http_method.Get ~head:true (Parts [ Literal "/static/login.css" ])
    Auth.Public

let get_static_icons_icon_192_png =
  make Http_method.Get ~head:true
    (Parts [ Literal "/static/icons/icon-192.png" ]) Auth.Public

let get_static_icons_icon_512_png =
  make Http_method.Get ~head:true
    (Parts [ Literal "/static/icons/icon-512.png" ]) Auth.Public

let get_static_icons_maskable_512_png =
  make Http_method.Get ~head:true
    (Parts [ Literal "/static/icons/maskable-512.png" ]) Auth.Public

let static_static =
  make Http_method.Get ~head:true (Static_prefix "/static") Auth.Owner

let all =
  [
    Route.Route get_login;
    Route.Route post_login;
    Route.Route post_api_logout;
    Route.Route post_api_logout_all;
    Route.Route get_api_transcribe_config;
    Route.Route post_api_transcribe;
    Route.Route get_api_transcribe_request_request_id;
    Route.Route get_api_transcribe_job_id;
    Route.Route post_api_transcribe_job_id_cancel;
    Route.Route post_api_transcribe_job_id_settle;
    Route.Route get_root;
    Route.Route get_sw_js;
    Route.Route get_manifest_webmanifest;
    Route.Route get_api_sessions;
    Route.Route get_api_agent_mail_self_pi_wakes;
    Route.Route post_api_agent_mail_self_pi_wake_ack;
    Route.Route get_api_portfolio_diff_selector;
    Route.Route post_api_event;
    Route.Route get_api_dirs;
    Route.Route get_api_pins;
    Route.Route post_api_pins;
    Route.Route post_api_dirs_recent;
    Route.Route post_api_projects_v1;
    Route.Route post_api_work_v1;
    Route.Route post_api_projects_artifacts_v1;
    Route.Route post_api_projects_issues_v1;
    Route.Route post_api_new;
    Route.Route post_api_adopt;
    Route.Route post_api_kill_name;
    Route.Route get_api_board_self;
    Route.Route put_api_board_self;
    Route.Route get_api_board_self_revisions;
    Route.Route get_api_board_self_revision;
    Route.Route get_api_board_self_revision_diff;
    Route.Route get_api_board_self_latest_change;
    Route.Route post_api_board_self_open;
    Route.Route post_api_board_self_refresh;
    Route.Route post_api_board_self_revision_restore;
    Route.Route get_api_agent_mail_self_peers;
    Route.Route get_api_flow_events;
    Route.Route get_api_session_info;
    Route.Route get_api_agent_mail_self_inbox;
    Route.Route post_api_agent_mail_self_read;
    Route.Route post_api_agent_mail_self_send;
    Route.Route post_api_agent_mail_self_reply;
    Route.Route post_api_agent_mail_self_ack;
    Route.Route post_api_forge_watch_self;
    Route.Route get_api_update_notes;
    Route.Route get_api_update_image;
    Route.Route get_api_agent_mail_consent;
    Route.Route get_api_agent_mail_overview;
    Route.Route get_api_agent_mail_messages;
    Route.Route get_api_config;
    Route.Route post_api_config_elevate;
    Route.Route post_api_config_elevate_revoke;
    Route.Route post_api_config_launch;
    Route.Route post_api_config_launch_options;
    Route.Route post_api_agent_mail_consent_request_id_decision;
    Route.Route post_api_agent_mail_consent_revoke;
    Route.Route get_api_accounts_profiles;
    Route.Route post_api_accounts_profiles_create;
    Route.Route post_api_accounts_profiles_provision;
    Route.Route get_api_accounts_profiles_provision_inspect;
    Route.Route post_api_accounts_profiles_provision_acknowledge;
    Route.Route get_api_accounts_profiles_provision_receipts;
    Route.Route post_api_accounts_profiles_provision_forget_receipt;
    Route.Route get_api_accounts_consent;
    Route.Route post_api_accounts_consent_set_global;
    Route.Route post_api_accounts_consent_set_pair;
    Route.Route post_api_accounts_consent_remove_pair;
    Route.Route post_api_accounts_consent_reset;
    Route.Route get_api_session_actions_self_request;
    Route.Route post_api_session_actions_self_request;
    Route.Route post_api_session_actions_operator_switch;
    Route.Route get_api_session_actions_operator_switch_request_id;
    Route.Route get_api_session_actions_self_accounts;
    Route.Route post_api_session_actions_request_id_recover_fence;
    Route.Route post_api_session_actions_request_id_claim;
    Route.Route post_api_session_actions_request_id_decision;
    Route.Route get_api_demo_scene_self;
    Route.Route get_api_demo_scene_self_revisions;
    Route.Route put_api_demo_scene_self;
    Route.Route post_api_demo_scene_self_open;
    Route.Route post_api_demo_scene_self_open_named;
    Route.Route get_api_demo_scene_self_catalog;
    Route.Route post_api_demo_scene_self_catalog;
    Route.Route get_api_demo_scene_self_selected;
    Route.Route put_api_demo_scene_self_selected;
    Route.Route get_api_demo_scene_self_selected_revisions;
    Route.Route post_api_demo_scene_self_selected_restore;
    Route.Route get_api_demo_scene_name_catalog;
    Route.Route get_api_demo_scene_name_selected;
    Route.Route get_api_demo_scene_name_selected_revisions;
    Route.Route post_api_demo_scene_name_selected_restore;
    Route.Route get_api_demo_scene_name;
    Route.Route get_demo_scene_name_demo_id_version;
    Route.Route get_demo_scene_name_version;
    Route.Route get_api_board_name_revisions;
    Route.Route get_api_board_name_revision;
    Route.Route get_api_board_name_revision_diff;
    Route.Route post_api_board_name_revision_restore;
    Route.Route get_api_board_name;
    Route.Route put_api_board_name;
    Route.Route post_api_organize;
    Route.Route post_api_restore;
    Route.Route get_api_restore_rebind;
    Route.Route post_api_restore_rebind;
    Route.Route post_api_restore_discard;
    Route.Route post_api_upload;
    Route.Route post_api_view;
    Route.Route post_api_ls;
    Route.Route post_api_open;
    Route.Route post_api_external_open;
    Route.Route post_api_stat;
    Route.Route get_api_docs;
    Route.Route get_view_rest;
    Route.Route get_viewlib_monaco_rest;
    Route.Route get_viewlib_name;
    Route.Route get_api_push_key;
    Route.Route post_api_push_subscribe;
    Route.Route post_api_push_unsubscribe;
    Route.Route post_api_push_detail;
    Route.Route post_api_push_act;
    Route.Route get_api_history;
    Route.Route get_api_history_search;
    Route.Route post_api_history_resume;
    Route.Route get_api_history_agent_sid;
    Route.Route delete_api_history_agent_sid;
  ]
  @ native_only
  @ [
    Route.Route get_ws_name;
    Route.Route get_favicon_svg;
    Route.Route get_static_login_js;
    Route.Route get_static_login_css;
    Route.Route get_static_icons_icon_192_png;
    Route.Route get_static_icons_icon_512_png;
    Route.Route get_static_icons_maskable_512_png;
    Route.Route static_static;
  ]

let static_public_files =
  [
    "/static/login.js";
    "/static/login.css";
    "/static/icons/icon-192.png";
    "/static/icons/icon-512.png";
    "/static/icons/maskable-512.png";
  ]

type lookup =
  | Found of Route.packed
  | Wrong_method of Http_method.t list
  | No_route

let lookup meth target =
  let matching =
    List.filter
      (fun (Route.Route r) -> Route.matches (Route.pattern r) target)
      all
  in
  match
    List.find_opt (fun (Route.Route r) -> Route.accepts r meth) matching
  with
  | Some route -> Found route
  | None -> (
      let allowed =
        List.concat_map
          (fun (Route.Route r) ->
            if Route.head r then [ Route.meth r; Http_method.Head ]
            else [ Route.meth r ])
          matching
      in
      let allowed =
        List.fold_left
          (fun acc m ->
            if List.exists (Http_method.equal m) acc then acc else acc @ [ m ])
          [] allowed
      in
      match allowed with [] -> No_route | _ :: _ -> Wrong_method allowed)
