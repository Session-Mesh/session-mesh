(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_active = 128
let max_active_per_source = 16
let max_terminal = 256
let ttl = 15. *. 60.
let claim_ttl = 45.

(* ------------------------------------------------------------ token classes *)

let is_digit c = c >= '0' && c <= '9'
let is_lower c = c >= 'a' && c <= 'z'
let is_upper c = c >= 'A' && c <= 'Z'
let is_alnum c = is_digit c || is_lower c || is_upper c
let is_hex c = is_digit c || (c >= 'a' && c <= 'f')
let is_urlsafe c = is_alnum c || c = '-' || c = '_'
let length_in s lo hi = String.length s >= lo && String.length s <= hi

(* The regular expressions of the Python module, as character classes. *)
let model_ok s =
  length_in s 1 128
  && is_alnum s.[0]
  && String.for_all
       (fun c ->
         is_alnum c || c = '.' || c = '_' || c = ':' || c = '/' || c = '-')
       s

let name_ok s = length_in s 1 48 && String.for_all is_urlsafe s

let account_ok s =
  length_in s 1 32
  && String.for_all (fun c -> is_lower c || is_digit c || c = '-') s

let tab_ok s = String.length s = 32 && String.for_all is_hex s
let revision_ok s = String.length s = 64 && String.for_all is_hex s

let conversation_ok s =
  length_in s 8 64 && is_alnum s.[0] && String.for_all is_urlsafe s

let agent_start_ok s = length_in s 1 20 && String.for_all is_digit s

let opencode_conversation_ok s =
  String.length s >= 5
  && String.length s <= 100
  && String.sub s 0 4 = "ses_"
  && String.for_all is_alnum (String.sub s 4 (String.length s - 4))

(* Comparison that does not stop at the first different byte. *)
let ct_equal a b =
  String.length a = String.length b
  &&
  let r = ref 0 in
  String.iteri (fun i c -> r := !r lor (Char.code c lxor Char.code b.[i])) a;
  !r = 0

module Request_id = struct
  type t = string

  let of_token s =
    if String.length s = 24 && String.for_all is_urlsafe s then Some s else None

  let to_string s = s

  type key = t option

  let key = of_token
  let key_id k = k
end

module Lease_secret = struct
  type t = string

  let of_token s =
    if String.length s = 32 && String.for_all is_urlsafe s then Some s else None

  let to_string s = s

  type key = t option

  let key = of_token
  let key_secret k = k
end

module Tab_nonce = struct
  type t = string

  let of_string s = if tab_ok s then Some s else None
  let to_string s = s
end

module Account = struct
  type t = string

  let of_string s = if account_ok s then Some s else None
  let to_string s = s
  let is_default s = String.equal s "default"
end

(* -------------------------------------------------------------------- JSON *)

(* Keys sorted, as [json.dumps(sort_keys=True)] writes them, and one entry per
   key: a repeated key keeps its last value, as the Python dict built from the
   same pairs does ([json.loads], [{**detail, "error": error}]). *)
let rec canonical : Yojson.Safe.t -> Yojson.Safe.t = function
  | `Assoc l ->
      let rec last_wins = function
        | (k, _) :: ((k', _) :: _ as rest) when String.equal k k' ->
            last_wins rest
        | kv :: rest -> kv :: last_wins rest
        | [] -> []
      in
      `Assoc
        (last_wins
           (List.stable_sort
              (fun (a, _) (b, _) -> String.compare a b)
              (List.map (fun (k, v) -> (k, canonical v)) l)))
  | `List l -> `List (List.map canonical l)
  | j -> j

module Source = struct
  type t = {
    agent : string;
    id : string;
    created : float;
    json : Yojson.Safe.t;
  }

  let of_yojson j =
    match Json_obj.of_yojson j with
    | Error _ -> None
    | Ok o -> (
        let created =
          match Json_obj.find o "created" with
          | Some (`Int n) -> Some (float_of_int n)
          | Some (`Float f) -> Some f
          | _ -> None
        in
        match (Json_obj.find o "id", created, Json_obj.find o "agent") with
        | Some (`String id), Some created, Some (`String agent) ->
            Some { agent; id; created; json = canonical j }
        | _ -> None)

  let agent s = s.agent
  let to_yojson s = s.json
end

(* ------------------------------------------------------------------ errors *)

type error =
  | Invalid_request_fields
  | Invalid_session_action
  | Invalid_account
  | Account_switch_unavailable
  | Same_account
  | Pi_binding_required
  | Opencode_binding_required
  | Invalid_switch_binding
  | Invalid_opencode_switch_binding
  | Only_switch_names_account
  | Only_switch_has_binding
  | Invalid_model
  | Settings_need_conversation
  | Settings_only_model_or_effort
  | Unsupported_effort
  | Specify_model_or_effort
  | Only_settings_selects_effort
  | Unknown_preset
  | Owner_only_preset of string
  | Invalid_name
  | Resume_current_only
  | Resume_unsupported
  | Switch_already_pending
  | Too_many_active
  | Too_many_for_source
  | Duplicate_id
  | Invalid_tab_identity

let error_message = function
  | Invalid_request_fields -> "Invalid request fields"
  | Invalid_session_action -> "Invalid session action"
  | Invalid_account -> "Invalid account"
  | Account_switch_unavailable ->
      "Account switching is unavailable for this agent"
  | Same_account -> "This session already runs under this account"
  | Pi_binding_required -> "Pi switching requires a native profile binding"
  | Opencode_binding_required ->
      "OpenCode switching requires a native profile binding"
  | Invalid_switch_binding -> "Invalid switch binding"
  | Invalid_opencode_switch_binding -> "Invalid OpenCode switch binding"
  | Only_switch_names_account -> "Only an account switch names an account"
  | Only_switch_has_binding -> "Only an account switch has a binding"
  | Invalid_model -> "Invalid model"
  | Settings_need_conversation ->
      "Settings changes require an exact conversation for a supported agent"
  | Settings_only_model_or_effort ->
      "Settings requests specify only a model or reasoning effort"
  | Unsupported_effort -> "Unsupported reasoning effort"
  | Specify_model_or_effort -> "Specify a model or reasoning effort"
  | Only_settings_selects_effort ->
      "Only a settings request selects a reasoning effort"
  | Unknown_preset -> "Unknown or disabled agent preset"
  | Owner_only_preset p ->
      Printf.sprintf
        "An agent cannot request a %s session: it runs without approvals or \
         sandbox, so only the owner can start one"
        p
  | Invalid_name -> "Invalid session name"
  | Resume_current_only -> "A resume can only target the current session"
  | Resume_unsupported -> "This agent does not support resume"
  | Switch_already_pending ->
      "An account switch is already pending for this session"
  | Too_many_active -> "Too many active session requests"
  | Too_many_for_source -> "Too many active requests for this session"
  | Duplicate_id -> "UNIQUE constraint failed: session_requests.id"
  | Invalid_tab_identity -> "Invalid tab identity"

(* ------------------------------------------------------------- validation *)

let ( let* ) = Result.bind
let switchable = [ "claude"; "codex"; "pi"; "opencode" ]
let settings_agents = [ "claude"; "codex" ]
let efforts = [ "low"; "medium"; "high" ]
let owner_only_presets = [ "codex-yolo" ]

(* The launch-option snapshot an approved [Create] is bound to. *)
type options = { tokens : string list; revision : string }

(* The four actions, indexed by what their approval carries: the option
   snapshot for a [Create], nothing for the others. A row pairs an ['a action]
   with an ['a state], so an approved [Create] without its snapshot, or with
   the approval of another action, cannot be built. *)
type _ action =
  | Create : {
      preset : string;
      name : string option;
      model : string option;
    }
      -> options action
  | Restart : { model : string option } -> unit action
  | Switch : {
      account : Account.t;
      from_account : Account.t;
      binding : Yojson.Safe.t option;
          (** [Some]: a native switch ([native_approved], [native_executing]) *)
    }
      -> unit action
  | Settings : {
      model : string option;
      effort : string option;
      conversation : string;
    }
      -> unit action

type request = Request : 'a action -> request

(* [_switch_binding]: a server-observed native pair; storing it grants no authority. *)
let switch_binding_of binding ~agent ~from_account ~account =
  let required =
    [
      "backend"; "source"; "target"; "conversation"; "agent_pid"; "agent_start";
    ]
  in
  let* b =
    match Json_obj.of_yojson binding with
    | Ok b -> Ok b
    | Error _ -> Error Invalid_switch_binding
  in
  let shape_ok =
    Json_obj.has_exactly b required
    || Json_obj.has_exactly b ("initiator" :: required)
       && Json_obj.find b "initiator" = Some (`String "operator")
  in
  if not shape_ok then Error Invalid_switch_binding
  else
    let get k = Option.get (Json_obj.find b k) in
    let* conversation =
      match (get "conversation", get "agent_pid", get "agent_start") with
      | `String c, `Int pid, `String start
        when conversation_ok c && pid > 0 && agent_start_ok start ->
          Ok c
      | _ -> Error Invalid_switch_binding
    in
    let* () =
      match get "backend" with
      | `String backend
        when String.equal backend agent && List.mem backend switchable ->
          Ok ()
      | _ -> Error Invalid_switch_binding
    in
    let* () =
      if
        String.equal agent "opencode"
        && (Account.is_default from_account
           || Account.is_default account
           || not (opencode_conversation_ok conversation))
      then Error Invalid_opencode_switch_binding
      else Ok ()
    in
    let* () =
      List.fold_left
        (fun acc (key, expected) ->
          let* () = acc in
          match Json_obj.of_yojson (get key) with
          | Ok part
            when Json_obj.has_exactly part [ "id"; "context_revision" ]
                 && Json_obj.find part "id"
                    = Some (`String (Account.to_string expected)) -> (
              match Json_obj.find part "context_revision" with
              | Some (`String r) when revision_ok r -> Ok ()
              | _ -> Error Invalid_switch_binding)
          | _ -> Error Invalid_switch_binding)
        (Ok ())
        [ ("source", from_account); ("target", account) ]
    in
    Ok (canonical binding)

let validate ~source ~body ~enabled_agents ~resumable ~current_account
    ~conversation ~switch_binding =
  let agent = Source.agent source in
  let* body =
    match Json_obj.of_yojson body with
    | Ok b -> Ok b
    | Error _ -> Error Invalid_request_fields
  in
  let* () =
    if
      Json_obj.within body
        [ "action"; "preset"; "name"; "model"; "account"; "effort" ]
    then Ok ()
    else Error Invalid_request_fields
  in
  let get = Json_obj.find body in
  let value k =
    match get k with Some `Null | None -> None | Some v -> Some v
  in
  let* action =
    match get "action" with
    | Some
        (`String (("create" | "restart" | "switch_account" | "settings") as a))
      ->
        Ok a
    | _ -> Error Invalid_session_action
  in
  let* switch =
    if action = "switch_account" then begin
      let* () =
        if Json_obj.has_exactly body [ "action"; "account" ] then Ok ()
        else Error Invalid_request_fields
      in
      let* account =
        match get "account" with
        | Some (`String a) -> (
            match Account.of_string a with
            | Some a -> Ok a
            | None -> Error Invalid_account)
        | _ -> Error Invalid_account
      in
      let* () =
        if List.mem agent switchable && List.mem agent resumable then Ok ()
        else Error Account_switch_unavailable
      in
      let* from_account =
        match current_account with
        | Some a -> Ok a
        | None -> Error Invalid_account
      in
      let* () =
        if Account.to_string account = Account.to_string from_account then
          Error Same_account
        else Ok ()
      in
      let* () =
        if agent = "pi" && switch_binding = None then Error Pi_binding_required
        else if agent = "opencode" && switch_binding = None then
          Error Opencode_binding_required
        else Ok ()
      in
      let* binding =
        match switch_binding with
        | None -> Ok None
        | Some b ->
            let* b = switch_binding_of b ~agent ~from_account ~account in
            Ok (Some b)
      in
      Ok (Some (account, from_account, binding))
    end
    else if Json_obj.mem body "account" then Error Only_switch_names_account
    else if switch_binding <> None then Error Only_switch_has_binding
    else Ok None
  in
  let* model =
    match value "model" with
    | None -> Ok None
    | Some (`String m) when model_ok m -> Ok (Some m)
    | Some _ -> Error Invalid_model
  in
  let* effort =
    if action = "settings" then begin
      let* () =
        match conversation with
        | Some c when c <> "" && List.mem agent settings_agents -> Ok ()
        | _ -> Error Settings_need_conversation
      in
      let* () =
        if Json_obj.within body [ "action"; "model"; "effort" ] then Ok ()
        else Error Settings_only_model_or_effort
      in
      let* effort =
        match get "effort" with
        | None -> Ok None
        | Some (`String e) when List.mem e efforts -> Ok (Some e)
        | Some _ -> Error Unsupported_effort
      in
      let* () =
        if
          (Json_obj.mem body "model" && model = None)
          || (model = None && effort = None)
        then Error Specify_model_or_effort
        else Ok ()
      in
      Ok effort
    end
    else if Json_obj.mem body "effort" then Error Only_settings_selects_effort
    else Ok None
  in
  match (action, switch) with
  | "switch_account", Some (account, from_account, binding) ->
      Ok (Request (Switch { account; from_account; binding }))
  | "create", _ ->
      let* preset =
        match value "preset" with
        | Some (`String p) -> Ok p
        | _ -> Error Unknown_preset
      in
      let* () =
        if List.mem preset owner_only_presets then
          Error (Owner_only_preset preset)
        else Ok ()
      in
      let* () =
        if List.mem preset enabled_agents then Ok () else Error Unknown_preset
      in
      let* name =
        match value "name" with
        | None -> Ok None
        | Some (`String n) when name_ok n -> Ok (Some n)
        | Some _ -> Error Invalid_name
      in
      Ok (Request (Create { preset; name; model }))
  | _ ->
      (* restart, and settings (which Python sends through the same branch) *)
      let* () =
        if value "preset" <> None || value "name" <> None then
          Error Resume_current_only
        else Ok ()
      in
      let* () =
        if List.mem agent resumable then Ok () else Error Resume_unsupported
      in
      if action = "settings" then
        Ok
          (Request
             (Settings
                {
                  model;
                  effort;
                  conversation = Option.value conversation ~default:"";
                }))
      else Ok (Request (Restart { model }))

(* ------------------------------------------------------------------- state *)

type lease = { tab : Tab_nonce.t; secret : Lease_secret.t; expires : float }
type outcome = Out_rejected | Out_completed | Out_failed | Out_unknown

(* ['a] is what the approval of the row's action carries ({!action}). *)
type 'a state =
  | S_pending
  | S_claimed of lease
  | S_approved of 'a
  | S_executing of 'a
  | S_terminal of { outcome : outcome; at : float }

type 'a row_of = {
  id : Request_id.t;
  action : 'a action;
  source : Source.t;
  created_at : float;
  state : 'a state;
  last_lease : lease option;
  decided : (Lease_secret.t * bool) option;
      (* the lease that decided, and the decision *)
  result : Yojson.Safe.t;
}

type row = Row : 'a row_of -> row

module Ids = Map.Make (String)

type t = { rows : row Ids.t; retain : Request_id.t -> bool; max_terminal : int }

let empty ?(retain_terminal = fun _ -> false) ?(max_terminal = max_terminal) ()
    =
  { rows = Ids.empty; retain = retain_terminal; max_terminal }

let length t = Ids.cardinal t.rows
let row_id (Row r) = r.id
let row_created (Row r) = r.created_at

let is_terminal (Row r) =
  match r.state with
  | S_terminal _ -> true
  | S_pending | S_claimed _ | S_approved _ | S_executing _ -> false

let is_active r = not (is_terminal r)

let active_count t =
  Ids.fold (fun _ r n -> if is_active r then n + 1 else n) t.rows 0

let terminal_at (Row r) =
  match r.state with
  | S_terminal { at; _ } -> at
  | S_pending | S_claimed _ | S_approved _ | S_executing _ -> Float.nan

let expired_approval =
  `Assoc [ ("error", `String "Authorization expired before execution") ]

let prune t ~now =
  (* a stale lease is not a decision: back to the queue, without either nonce *)
  let rows =
    Ids.map
      (fun (Row r) ->
        match r.state with
        | S_claimed l when l.expires <= now ->
            Row { r with state = S_pending; last_lease = None }
        | S_pending | S_claimed _ | S_approved _ | S_executing _ | S_terminal _
          ->
            Row r)
      t.rows
  in
  (* approved but never started is known not to have executed *)
  let rows =
    Ids.map
      (fun (Row r) ->
        match r.state with
        | S_approved _ when r.created_at +. ttl <= now ->
            Row
              {
                r with
                state = S_terminal { outcome = Out_failed; at = now };
                result = expired_approval;
              }
        | S_pending | S_claimed _ | S_approved _ | S_executing _ | S_terminal _
          ->
            Row r)
      rows
  in
  let rows =
    Ids.filter
      (fun _ (Row r) ->
        match r.state with
        | S_pending | S_claimed _ -> not (r.created_at +. ttl <= now)
        | S_terminal { at; _ } -> not (at +. ttl <= now && not (t.retain r.id))
        | S_approved _ | S_executing _ -> true)
      rows
  in
  (* terminal history has its own budget: oldest results go first *)
  let unprotected =
    Ids.fold
      (fun _ r acc ->
        if is_terminal r && not (t.retain (row_id r)) then r :: acc else acc)
      rows []
    |> List.sort (fun a b ->
        let c = compare (terminal_at b) (terminal_at a) in
        if c <> 0 then c
        else
          String.compare
            (Request_id.to_string (row_id b))
            (Request_id.to_string (row_id a)))
  in
  let rec drop n = function
    | [] -> []
    | l when n <= 0 -> l
    | _ :: r -> drop (n - 1) r
  in
  let rows =
    List.fold_left
      (fun rows r -> Ids.remove (Request_id.to_string (row_id r)) rows)
      rows
      (drop t.max_terminal unprotected)
  in
  { t with rows }

(* ------------------------------------------------------------------- views *)

type public_state =
  | Pending
  | Claimed
  | Approved
  | Executing
  | Rejected
  | Completed
  | Failed
  | Execution_unknown

let state_to_string = function
  | Pending -> "pending"
  | Claimed -> "claimed"
  | Approved -> "approved"
  | Executing -> "executing"
  | Rejected -> "rejected"
  | Completed -> "completed"
  | Failed -> "failed"
  | Execution_unknown -> "execution_unknown"

type view = {
  id : Request_id.t;
  action : string;
  source : Source.t;
  preset : string option;
  name : string option;
  model : string option;
  effort : string option;
  conversation : string option;
  account : string option;
  from_account : string option;
  state : public_state;
  created_at : float;
  result : Yojson.Safe.t;
  lease_expires_at : float option;
  switch_binding : Yojson.Safe.t option;
}

let view_of (Row r) : view =
  let agent = Source.agent r.source in
  let state =
    match r.state with
    | S_pending -> Pending
    | S_claimed _ -> Claimed
    | S_approved _ -> Approved
    | S_executing _ -> Executing
    | S_terminal { outcome = Out_rejected; _ } -> Rejected
    | S_terminal { outcome = Out_completed; _ } -> Completed
    | S_terminal { outcome = Out_failed; _ } -> Failed
    | S_terminal { outcome = Out_unknown; _ } -> Execution_unknown
  in
  let base =
    {
      id = r.id;
      action = "";
      source = r.source;
      preset = None;
      name = None;
      model = None;
      effort = None;
      conversation = None;
      account = None;
      from_account = None;
      state;
      created_at = r.created_at;
      result = r.result;
      lease_expires_at = Option.map (fun l -> l.expires) r.last_lease;
      switch_binding = None;
    }
  in
  match r.action with
  | Create { preset; name; model } ->
      { base with action = "create"; preset = Some preset; name; model }
  | Restart { model } ->
      { base with action = "restart"; preset = Some agent; model }
  | Switch { account; from_account; binding } ->
      {
        base with
        action = "switch_account";
        preset = Some agent;
        account = Some (Account.to_string account);
        from_account = Some (Account.to_string from_account);
        switch_binding = binding;
      }
  | Settings { model; effort; conversation } ->
      {
        base with
        action = "settings";
        preset = Some agent;
        model;
        effort;
        conversation = Some conversation;
      }

let opt_json f = function None -> `Null | Some v -> f v
let str = fun s -> `String s

let public_to_yojson (v : view) =
  `Assoc
    ([
       ("id", `String (Request_id.to_string v.id));
       ("action", `String v.action);
       ("source", Source.to_yojson v.source);
       ("preset", opt_json str v.preset);
       ("name", opt_json str v.name);
       ("model", opt_json str v.model);
       ("account", opt_json str v.account);
       ("from_account", opt_json str v.from_account);
       ("state", `String (state_to_string v.state));
       ("created_at", `Float v.created_at);
       ("result", v.result);
       ("lease_expires_at", opt_json (fun f -> `Float f) v.lease_expires_at);
     ]
    @
    if v.action = "settings" then [ ("effort", opt_json str v.effort) ] else []
    )

(* ------------------------------------------------------------------ queries *)

(* A key that is not a token matches no row: every stored id is one. *)
let find t (key : Request_id.key) =
  Option.bind (Request_id.key_id key) (fun id ->
      Ids.find_opt (Request_id.to_string id) t.rows)

let lookup t key = Option.map view_of (find t key)

let put t r =
  { t with rows = Ids.add (Request_id.to_string (row_id r)) r t.rows }

let by_age rows =
  List.sort
    (fun a b ->
      let c = compare (row_created a) (row_created b) in
      if c <> 0 then c
      else
        String.compare
          (Request_id.to_string (row_id a))
          (Request_id.to_string (row_id b)))
    rows

let rows_where t p =
  Ids.fold (fun _ r acc -> if p r then r :: acc else acc) t.rows [] |> by_age

(* Python compares a source in two different ways, and the port keeps both.

   [same_text]: the per-source quota is SQL equality of the stored text
   [json.dumps(source, sort_keys=True)]. Two texts are equal when the values
   have the same JSON kinds and the same values: an int is never equal to a
   float ("2" against "2.0"), every NaN prints "NaN" (so NaN matches NaN), and
   -0.0 prints "-0.0" (so it differs from 0.0): floats compare by bits, NaNs
   all alike.

   [python_equal]: [own] and the pending-switch rule use Python [==] on the
   decoded values: numbers by exact value across int, float and bool
   ([2 == 2.0], [True == 1]), NaN equal to nothing (the two sides are distinct
   float objects, so the identity shortcut of container comparison never
   applies), objects as key sets. *)
let rec same_text (a : Yojson.Safe.t) (b : Yojson.Safe.t) =
  match (a, b) with
  | `Float x, `Float y ->
      (Float.is_nan x && Float.is_nan y)
      || Int64.equal (Int64.bits_of_float x) (Int64.bits_of_float y)
  | `Int x, `Int y -> x = y
  | `Intlit x, `Intlit y | `String x, `String y -> String.equal x y
  | `Bool x, `Bool y -> x = y
  | `Null, `Null -> true
  | `List x, `List y ->
      List.length x = List.length y && List.for_all2 same_text x y
  | `Assoc _, `Assoc _ -> (
      match (canonical a, canonical b) with
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all2
               (fun (k, v) (l, w) -> String.equal k l && same_text v w)
               x y
      | _ -> false)
  | ( ( `Float _ | `Int _ | `Intlit _ | `String _ | `Bool _ | `Null | `List _
      | `Assoc _ ),
      _ ) ->
      false

type number = Exact of int | Approx of float | Big of string

let number_of : Yojson.Safe.t -> number option = function
  | `Int n -> Some (Exact n)
  | `Bool b -> Some (Exact (Bool.to_int b))
  | `Float f -> Some (Approx f)
  | `Intlit s -> Some (Big s)
  | `String _ | `Null | `List _ | `Assoc _ -> None

(* exact comparison of an int and a float, as Python does (no rounding) *)
let int_is_float n f =
  Float.is_integer f && f >= -0x1p62 && f < 0x1p62 && Float.to_int f = n

let big_is_float s f =
  Float.is_integer f && String.equal (Printf.sprintf "%.0f" f) s

let rec python_equal (a : Yojson.Safe.t) (b : Yojson.Safe.t) =
  match (number_of a, number_of b) with
  | Some x, Some y -> (
      match (x, y) with
      | Exact x, Exact y -> x = y
      | Approx x, Approx y -> x = y (* NaN is unequal to itself *)
      | Exact n, Approx f | Approx f, Exact n -> int_is_float n f
      | Big x, Big y -> String.equal x y
      | Big s, Approx f | Approx f, Big s -> big_is_float s f
      | Big _, Exact _ | Exact _, Big _ -> false)
  | Some _, None | None, Some _ -> false
  | None, None -> (
      match (a, b) with
      | `String x, `String y -> String.equal x y
      | `Null, `Null -> true
      | `List x, `List y ->
          List.length x = List.length y && List.for_all2 python_equal x y
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all
               (fun (k, v) ->
                 match List.assoc_opt k y with
                 | Some w -> python_equal v w
                 | None -> false)
               x
      | _ -> false)

let create t ~now ~id ~source ~body ~enabled_agents ~resumable ?current_account
    ?conversation ?switch_binding ?(unique_active_switch = false) () =
  let now = Instant.to_seconds now in
  let* (Request action) =
    validate ~source ~body ~enabled_agents ~resumable ~current_account
      ~conversation ~switch_binding
  in
  (* Python raises inside the transaction: a refusal also rolls the pruning back *)
  let pruned = prune t ~now in
  let active = rows_where pruned is_active in
  let same_source (Row r) =
    same_text (Source.to_yojson r.source) (Source.to_yojson source)
  in
  let* () =
    if unique_active_switch then begin
      let same_incarnation (Row r) =
        match r.action with
        | Switch _ ->
            let get s k =
              match Source.to_yojson s with
              | `Assoc l -> List.assoc_opt k l
              | _ -> None
            in
            (* [stored.get(key) == source[key]] *)
            List.for_all
              (fun k ->
                match (get r.source k, get source k) with
                | Some x, Some y -> python_equal x y
                | None, _ | _, None -> false)
              [ "id"; "created"; "agent" ]
        | Create _ | Restart _ | Settings _ -> false
      in
      if List.exists same_incarnation active then Error Switch_already_pending
      else Ok ()
    end
    else Ok ()
  in
  let* () =
    if List.length active >= max_active then Error Too_many_active else Ok ()
  in
  let* () =
    if List.length (List.filter same_source active) >= max_active_per_source
    then Error Too_many_for_source
    else Ok ()
  in
  (* the PRIMARY KEY: Python's INSERT raises IntegrityError and the row stays *)
  let* () =
    if Ids.mem (Request_id.to_string id) pruned.rows then Error Duplicate_id
    else Ok ()
  in
  let row =
    Row
      {
        id;
        action;
        source;
        created_at = now;
        state = S_pending;
        last_lease = None;
        decided = None;
        result = `Null;
      }
  in
  Ok (put pruned row, view_of row)

let own t ~now ~id ~source =
  let t = prune t ~now:(Instant.to_seconds now) in
  ( t,
    match find t id with
    | Some (Row r as row)
      when python_equal (Source.to_yojson r.source) (Source.to_yojson source) ->
        Some (view_of row)
    | Some _ | None -> None )

let pending t ~now =
  let t = prune t ~now:(Instant.to_seconds now) in
  ( t,
    List.map view_of
      (rows_where t (fun (Row r) ->
           match r.state with
           | S_pending | S_claimed _ -> true
           | S_approved _ | S_executing _ | S_terminal _ -> false)) )

let status t ~now ~id =
  let t = prune t ~now:(Instant.to_seconds now) in
  (t, lookup t id)

type grant = {
  request : view;
  tab_nonce : Tab_nonce.t;
  claim_nonce : Lease_secret.t;
  lease_expires_at : float;
}

(* the presented secret is the lease's: compared without stopping early *)
let holds (l : lease) (presented : Lease_secret.key) =
  match Lease_secret.key_secret presented with
  | Some s ->
      ct_equal (Lease_secret.to_string l.secret) (Lease_secret.to_string s)
  | None -> false

let claim t ~now ~id ~tab_nonce ?claim_nonce ~fresh () =
  let now = Instant.to_seconds now in
  let t = prune t ~now in
  match find t id with
  | None -> (t, None)
  | Some (Row r) -> (
      match r.state with
      | S_claimed l ->
          (* the tab nonce is routing metadata: only the secret of the winning page renews *)
          let ok =
            match claim_nonce with
            | None -> false
            | Some presented ->
                String.equal
                  (Tab_nonce.to_string l.tab)
                  (Tab_nonce.to_string tab_nonce)
                && holds l presented
          in
          if ok then
            ( t,
              Some
                {
                  request = view_of (Row r);
                  tab_nonce;
                  claim_nonce = l.secret;
                  lease_expires_at = l.expires;
                } )
          else (t, None)
      | S_pending when claim_nonce <> None -> (t, None)
      | S_pending ->
          let expires = Float.min (now +. claim_ttl) (r.created_at +. ttl) in
          let lease = { tab = tab_nonce; secret = fresh; expires } in
          let row =
            Row { r with state = S_claimed lease; last_lease = Some lease }
          in
          ( put t row,
            Some
              {
                request = view_of row;
                tab_nonce;
                claim_nonce = fresh;
                lease_expires_at = expires;
              } )
      | S_approved _ | S_executing _ | S_terminal _ -> (t, None))

let matches_decision (Row r) ~approve ~claim_nonce =
  match (r.decided, Lease_secret.key_secret claim_nonce) with
  | Some (n, d), Some presented ->
      ct_equal (Lease_secret.to_string n) (Lease_secret.to_string presented)
      && d = approve
  | Some _, None | None, _ -> false

let existing_decision t ~now ~id ~approve ~claim_nonce =
  let t = prune t ~now:(Instant.to_seconds now) in
  ( t,
    match find t id with
    | Some row when matches_decision row ~approve ~claim_nonce ->
        Some (view_of row)
    | Some _ | None -> None )

(* What approving this action records: the option snapshot of a [Create]
   (refused without one), nothing for the others. *)
let approval_of : type a. a action -> options option -> a option =
 fun action snapshot ->
  match action with
  | Create _ -> snapshot
  | Restart _ -> Some ()
  | Switch _ -> Some ()
  | Settings _ -> Some ()

let decide t ~now ~id ~approve ~claim_nonce ?approved_options ?options_revision
    () =
  let now = Instant.to_seconds now in
  let t = prune t ~now in
  match find t id with
  | None -> (t, None)
  | Some row when matches_decision row ~approve ~claim_nonce ->
      (t, Some (view_of row))
  | Some (Row r) -> (
      match r.state with
      | S_claimed l when holds l claim_nonce && not (l.expires <= now) -> (
          let snapshot =
            match (approved_options, options_revision) with
            | Some tokens, Some revision -> Some { tokens; revision }
            | Some _, None | None, _ -> None
          in
          let next =
            if approve then
              Option.map (fun a -> S_approved a) (approval_of r.action snapshot)
            else Some (S_terminal { outcome = Out_rejected; at = now })
          in
          match next with
          | None -> (t, None)
          | Some state ->
              let t =
                put t (Row { r with state; decided = Some (l.secret, approve) })
              in
              let t = if approve then t else prune t ~now in
              (t, lookup t id))
      | S_pending | S_claimed _ | S_approved _ | S_executing _ | S_terminal _ ->
          (t, None))

let approved t ~now =
  let t = prune t ~now:(Instant.to_seconds now) in
  ( t,
    List.map view_of
      (rows_where t (fun (Row r) ->
           match r.state with
           | S_approved _ -> true
           | S_pending | S_claimed _ | S_executing _ | S_terminal _ -> false))
  )

(* the approved launch options of a [Create] *)
let launch_options : type a. a action -> a -> string list option =
 fun action approval ->
  match action with
  | Create _ -> Some approval.tokens
  | Restart _ | Switch _ | Settings _ -> None

let begin_execution t ~now ~id =
  let t = prune t ~now:(Instant.to_seconds now) in
  match find t id with
  | Some (Row r) -> (
      match r.state with
      | S_approved approval ->
          let row = Row { r with state = S_executing approval } in
          (put t row, Some (view_of row, launch_options r.action approval))
      | S_pending | S_claimed _ | S_executing _ | S_terminal _ -> (t, None))
  | None -> (t, None)

let finish t ~now ~id ?(result = `Null) ?error ?(detail = []) () =
  let now = Instant.to_seconds now in
  match find t id with
  | Some (Row ({ state = S_executing _; _ } as r)) ->
      let outcome, value =
        match error with
        | None -> (Out_completed, canonical result)
        | Some e ->
            ( Out_failed,
              canonical
                (`Assoc
                   (List.remove_assoc "error" detail @ [ ("error", `String e) ]))
            )
      in
      let row =
        Row { r with state = S_terminal { outcome; at = now }; result = value }
      in
      let t = prune (put t row) ~now in
      (t, lookup t id)
  | Some _ | None -> (t, None)

let unknown_after_restart =
  `Assoc [ ("error", `String "Execution result unknown after restart") ]

let reopen t ~now =
  let now = Instant.to_seconds now in
  let rows =
    Ids.map
      (fun (Row r) ->
        match r.state with
        | S_executing _ ->
            Row
              {
                r with
                state = S_terminal { outcome = Out_unknown; at = now };
                result = unknown_after_restart;
              }
        | S_pending | S_claimed _ | S_approved _ | S_terminal _ -> Row r)
      t.rows
  in
  prune { t with rows } ~now

let raw_states t =
  Ids.fold
    (fun id (Row r) acc ->
      let approved, executing =
        match r.action with
        | Create _ -> ("approved_options_v1", "executing")
        | Settings _ -> ("settings_approved", "settings_executing")
        | Switch { binding = Some _; _ } ->
            ("native_approved", "native_executing")
        | Switch { binding = None; _ } | Restart _ -> ("approved", "executing")
      in
      let name =
        match r.state with
        | S_pending -> "pending"
        | S_claimed _ -> "claimed"
        | S_approved _ -> approved
        | S_executing _ -> executing
        | S_terminal { outcome = Out_rejected; _ } -> "rejected"
        | S_terminal { outcome = Out_completed; _ } -> "completed"
        | S_terminal { outcome = Out_failed; _ } -> "failed"
        | S_terminal { outcome = Out_unknown; _ } -> "execution_unknown"
      in
      (id, name) :: acc)
    t.rows []
  |> List.rev
