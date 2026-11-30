(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe

module B64u = struct
  let encode s =
    Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet s

  (* CPython 3.14's binascii.a2b_base64 (non-strict) after urlsafe_b64decode's
     translation of [-_] to [+/]: bytes outside the alphabet and every padding
     character are skipped; at the end a dangling character is an error, and
     two or three dangling ones are fine only when the padding that follows the
     last data character completes the quad. *)
  let decode text =
    if String.exists (fun c -> Char.code c >= 128) text then Error `Bad_padding
    else
    let value c =
      match c with
      | 'A' .. 'Z' -> Some (Char.code c - 65)
      | 'a' .. 'z' -> Some (Char.code c - 71)
      | '0' .. '9' -> Some (Char.code c + 4)
      | '+' | '-' -> Some 62
      | '/' | '_' -> Some 63
      | _ -> None
    in
    let text = text ^ String.make ((4 - (String.length text mod 4)) mod 4) '=' in
    let out = Buffer.create 64 in
    let n = String.length text in
    let rec go i quad pads left =
      if i >= n then
        if quad = 0 || (quad >= 2 && quad + pads >= 4) then Ok (Buffer.contents out)
        else Error `Bad_padding
      else
        match text.[i] with
        | '=' -> go (i + 1) quad (pads + 1) left
        | c -> (
            match value c with
            | None -> go (i + 1) quad pads left
            | Some v -> (
                match quad with
                | 0 -> go (i + 1) 1 0 v
                | 1 ->
                    Buffer.add_char out (Char.chr (((left lsl 2) lor (v lsr 4)) land 255));
                    go (i + 1) 2 0 (v land 15)
                | 2 ->
                    Buffer.add_char out (Char.chr (((left lsl 4) lor (v lsr 2)) land 255));
                    go (i + 1) 3 0 (v land 3)
                | _ ->
                    Buffer.add_char out (Char.chr (((left lsl 6) lor v) land 255));
                    go (i + 1) 0 0 0))
    in
    go 0 0 0 0
end

module Endpoint = struct
  type t = { text : string; host : string }

  let push_hosts =
    [ "fcm.googleapis.com"; "updates.push.services.mozilla.com"; ".push.apple.com"; ".notify.windows.com" ]

  let code_points s =
    let n = ref 0 in
    String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
    !n

  let ends_with ~suffix s =
    let ls = String.length s and lx = String.length suffix in
    ls >= lx && String.sub s (ls - lx) lx = suffix

  (* urlsplit drops tab, CR and LF anywhere and strips leading control
     characters and spaces; the scheme is case-insensitive. *)
  let of_string endpoint =
    if code_points endpoint > 1024 then None
    else
      let cleaned =
        String.concat "" (String.split_on_char '\t' endpoint)
        |> String.split_on_char '\r' |> String.concat ""
        |> String.split_on_char '\n' |> String.concat ""
      in
      let start = ref 0 in
      while !start < String.length cleaned && Char.code cleaned.[!start] <= 32 do
        incr start
      done;
      let u = String.sub cleaned !start (String.length cleaned - !start) in
      let prefix = "https://" in
      if String.length u < 8 || String.lowercase_ascii (String.sub u 0 8) <> prefix then None
      else
        let rest = String.sub u 8 (String.length u - 8) in
        let stop =
          let rec f i =
            if i >= String.length rest then i
            else match rest.[i] with '/' | '?' | '#' -> i | _ -> f (i + 1)
          in
          f 0
        in
        let netloc = String.sub rest 0 stop in
        (* '@': userinfo (even empty) refused; '[': a bracketed host can match
           no allowed host; a port refuses, except the empty one of a trailing
           ':' (None for Python 3.11 and later). *)
        let netloc =
          match String.index_opt netloc ':' with
          | Some i when i = String.length netloc - 1 -> String.sub netloc 0 i
          | _ -> netloc
        in
        if String.contains netloc '@' || String.contains netloc ':' || String.contains netloc '['
        then None
        else
          let host = String.lowercase_ascii netloc in
          if
            host <> ""
            && List.exists
                 (fun h ->
                   host = h || (h.[0] = '.' && ends_with ~suffix:h host))
                 push_hosts
          then Some { text = endpoint; host }
          else None

  let to_string e = e.text
  let host e = e.host
end

module Subscription = struct
  type error = Invalid_subscription | Invalid_keys

  let error_message = function
    | Invalid_subscription -> "Invalid subscription"
    | Invalid_keys -> "Invalid keys"

  type t = { endpoint : Endpoint.t; p256dh : string; auth : string }

  (* str(value) of the JSON scalars; a container's repr is not reproduced
     (listed in the PR as a divergence: Python decodes a list holding the
     base64 text, this refuses it). *)
  let text_of = function
    | None -> Some ""
    | Some (`String s) -> Some s
    | Some `Null -> Some "None"
    | Some (`Bool true) -> Some "True"
    | Some (`Bool false) -> Some "False"
    | Some (`Int n) -> Some (string_of_int n)
    | Some (`Intlit s) -> Some s
    | Some (`Float f) -> Some (Printf.sprintf "%.17g" f)
    | Some _ -> None

  let parse = function
    | `Assoc fields -> (
        let last k =
          List.fold_left (fun acc (k', v) -> if k' = k then Some v else acc) None fields
        in
        match last "endpoint" with
        | Some (`String e) -> (
            match Endpoint.of_string e with
            | None -> Error Invalid_subscription
            | Some endpoint -> (
                let keys = match last "keys" with Some (`Assoc k) -> k | _ -> [] in
                let key name =
                  text_of
                    (List.fold_left
                       (fun acc (k', v) -> if k' = name then Some v else acc)
                       None keys)
                in
                match (key "p256dh", key "auth") with
                | Some p, Some a -> (
                    match (B64u.decode p, B64u.decode a) with
                    | Ok p, Ok a
                      when String.length p = 65 && p.[0] = '\004' && String.length a = 16 ->
                        Ok { endpoint; p256dh = B64u.encode p; auth = B64u.encode a }
                    | _ -> Error Invalid_keys)
                | _ -> Error Invalid_keys))
        | _ -> Error Invalid_subscription)
    | _ -> Error Invalid_subscription
end

module Subs = struct
  type sub = { endpoint : Endpoint.t; detail : bool; fields : (string * Y.t) list }
  type t = sub list

  let max_subs = 20
  let endpoint s = s.endpoint
  let detail s = s.detail

  let keys s =
    match (List.assoc_opt "p256dh" s.fields, List.assoc_opt "auth" s.fields) with
    | Some (`String p), Some (`String a) -> Some (p, a)
    | _ -> None

  let of_record = function
    | `Assoc fields -> (
        (* keys already distinct: the decoder keeps the last of a duplicate *)
        match List.assoc_opt "endpoint" fields with
        | Some (`String e) -> (
            match Endpoint.of_string e with
            | None -> None
            | Some endpoint ->
                let detail = List.assoc_opt "detail" fields = Some (`Bool true) in
                Some { endpoint; detail; fields })
        | _ -> None)
    | _ -> None

  let of_json = function `List l -> List.filter_map of_record l | _ -> []

  let of_text text =
    match Mesh_jsonl_value.decode { Mesh_jsonl_value.max_bytes = max_int; max_depth = 128; invalid_utf8 = Reject } text with
    | Ok j -> of_json j
    | Error _ -> []

  let record s =
    let fields =
      if List.mem_assoc "detail" s.fields then
        List.map (fun (k, v) -> if k = "detail" then (k, `Bool s.detail) else (k, v)) s.fields
      else s.fields @ [ ("detail", `Bool s.detail) ]
    in
    `Assoc fields

  let to_json t = `List (List.map record t)
  let to_text t = Py_json.dumps (to_json t)

  let take_last n l =
    let len = List.length l in
    if len <= n then l else List.filteri (fun i _ -> i >= len - n) l

  let same e s = Endpoint.to_string s.endpoint = e

  let add ~now subs (sub : Subscription.t) ~detail =
    let e = Endpoint.to_string sub.endpoint in
    let before = List.find_opt (same e) subs in
    let others = List.filter (fun s -> not (same e s)) subs in
    let flag =
      match detail with
      | Some d -> d
      | None -> ( match before with Some b -> b.detail | None -> false)
    in
    let fields =
      [ ("endpoint", `String e); ("p256dh", `String sub.p256dh); ("auth", `String sub.auth);
        ("added", `Float now); ("detail", `Bool flag) ]
    in
    (take_last max_subs (others @ [ { endpoint = sub.endpoint; detail = flag; fields } ]), flag)

  let set_detail subs e flag =
    if List.exists (same e) subs then
      (List.map (fun s -> if same e s then { s with detail = flag } else s) subs, true)
    else (subs, false)

  let remove subs e =
    let kept = List.filter (fun s -> not (same e s)) subs in
    (kept, List.length kept <> List.length subs)
end

(* ------------------------------------------------------------- keys *)

module Vapid_key = struct
  module D = Mirage_crypto_ec.P256.Dsa

  type t = { priv : D.priv; pub : string; secret : string }

  let of_secret secret =
    match D.priv_of_octets secret with
    | Ok priv -> Some { priv; pub = D.pub_to_octets (D.pub_of_priv priv); secret }
    | Error _ -> None

  let rec generate ~random =
    match of_secret (random 32) with Some k -> k | None -> generate ~random

  let public t = B64u.encode t.pub

  (* PKCS8 PrivateKeyInfo for P-256 as cryptography writes it. *)
  let prefix =
    "\x30\x81\x87\x02\x01\x00\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x04\x6d\x30\x6b\x02\x01\x01\x04\x20"

  let suffix = "\xa1\x44\x03\x42\x00"
  let der t = prefix ^ t.secret ^ suffix ^ t.pub

  let begin_marker = "-----BEGIN PRIVATE KEY-----"
  let end_marker = "-----END PRIVATE KEY-----"
  let to_der = der

  let to_pem t =
    let b = Base64.encode_string (der t) in
    let buf = Buffer.create 256 in
    Buffer.add_string buf (begin_marker ^ "\n");
    let n = String.length b in
    let rec lines i =
      if i < n then (
        Buffer.add_string buf (String.sub b i (min 64 (n - i)));
        Buffer.add_char buf '\n';
        lines (i + 64))
    in
    lines 0;
    Buffer.add_string buf (end_marker ^ "\n");
    Buffer.contents buf

  let of_der d =
    if
      String.length d = String.length prefix + 32 + String.length suffix + 65
      && String.sub d 0 (String.length prefix) = prefix
      && String.sub d (String.length prefix + 32) (String.length suffix) = suffix
    then
      match of_secret (String.sub d (String.length prefix) 32) with
      | Some k when der k = d -> Ok k
      | _ -> Error `Unreadable_key
    else Error `Unreadable_key

  let of_pem pem =
    let lines =
      String.split_on_char '\n' pem |> List.map String.trim |> List.filter (fun l -> l <> "")
    in
    match lines with
    | first :: rest when first = begin_marker -> (
        match List.rev rest with
        | last :: body_rev when last = end_marker -> (
            match Base64.decode (String.concat "" (List.rev body_rev)) with
            | Ok d -> of_der d
            | Error _ -> Error `Unreadable_key)
        | _ -> Error `Unreadable_key)
    | _ -> Error `Unreadable_key
end

(* ------------------------------------------------------- encryption *)

module Encrypt = struct
  let buckets = [ 512; 1024; 2048; 3072 ]

  let padded data =
    let data = data ^ "\x02" in
    let len = String.length data in
    let size = match List.find_opt (fun b -> b >= len) buckets with Some b -> b | None -> len in
    data ^ String.make (size - len) '\000'

  let hmac ~key data = Digestif.SHA256.(to_raw_string (hmac_string ~key data))
  let extract salt ikm = hmac ~key:salt ikm
  let expand prk info len = String.sub (hmac ~key:prk (info ^ "\x01")) 0 len

  type error = Bad_public_key

  let rec ephemeral random =
    match Mirage_crypto_ec.P256.Dh.secret_of_octets (random 32) with
    | Ok k -> k
    | Error _ -> ephemeral random

  let encrypt ~random ?salt ?sender ?(pad = false) payload (sub : Subscription.t) =
    let module Dh = Mirage_crypto_ec.P256.Dh in
    match B64u.decode sub.p256dh with
    | Error _ -> Error Bad_public_key
    | Ok ua_public -> (
        let sender, as_public =
          match sender with
          | Some s -> ( match Dh.secret_of_octets s with Ok k -> k | Error _ -> invalid_arg "sender")
          | None -> ephemeral random
        in
        match Dh.key_exchange sender ua_public with
        | Error _ -> Error Bad_public_key
        | Ok shared ->
            let auth = match B64u.decode sub.auth with Ok a -> a | Error _ -> "" in
            let ikm =
              expand (extract auth shared) ("WebPush: info\000" ^ ua_public ^ as_public) 32
            in
            let salt = match salt with Some s -> s | None -> random 16 in
            let prk = extract salt ikm in
            let cek = expand prk "Content-Encoding: aes128gcm\000" 16 in
            let nonce = expand prk "Content-Encoding: nonce\000" 12 in
            let plain = if pad then padded payload else payload ^ "\x02" in
            let key = Mirage_crypto.AES.GCM.of_secret cek in
            let record = Mirage_crypto.AES.GCM.authenticate_encrypt ~key ~nonce plain in
            Ok
              (salt ^ "\000\000\016\000"
              ^ String.make 1 (Char.chr (String.length as_public))
              ^ as_public ^ record))
end

(* --------------------------------------------------------------- JSON *)

let json_dumps v = Py_json.dumps ~ensure_ascii:false v

(* -------------------------------------------------------------- VAPID *)

module Vapid = struct
  let contact = "mailto:session-mesh@invalid"

  let header key endpoint ~now =
    let claims =
      Printf.sprintf {|{"aud":"https://%s","exp":%d,"sub":"%s"}|} (Endpoint.host endpoint)
        (int_of_float (Float.floor (now +. 43200.))) contact
    in
    let signing_input =
      B64u.encode {|{"typ": "JWT", "alg": "ES256"}|} ^ "." ^ B64u.encode claims
    in
    let digest = Digestif.SHA256.(to_raw_string (digest_string signing_input)) in
    let r, s = Mirage_crypto_ec.P256.Dsa.sign ~mask:`No ~key:key.Vapid_key.priv digest in
    let pad32 x = String.make (32 - String.length x) '\000' ^ x in
    Printf.sprintf "vapid t=%s.%s, k=%s" signing_input
      (B64u.encode (pad32 r ^ pad32 s))
      (Vapid_key.public key)
end

(* ------------------------------------------------------------ sending *)

module Deliver = struct
  module type HTTP = sig
    val post : url:string -> headers:(string * string) list -> body:string -> int
  end

  let gone = [ 401; 403; 404; 410 ]

  type outcome = Sent | Refused of int | Dropped of int | Unreachable | Failed

  module Make (H : HTTP) = struct
    let send ~random ~key ~now ?(ttl = 3600) (sub : Subs.sub) message =
      let p, a =
        match Subs.keys sub with Some k -> k | None -> failwith "subscription without keys"
      in
      let parsed =
        match
          Subscription.parse
            (`Assoc
               [ ("endpoint", `String (Endpoint.to_string (Subs.endpoint sub)));
                 ("keys", `Assoc [ ("p256dh", `String p); ("auth", `String a) ]) ])
        with
        | Ok s -> s
        | Error _ -> failwith "invalid subscription keys"
      in
      let body =
        match Encrypt.encrypt ~random ~pad:true (json_dumps message) parsed with
        | Ok b -> b
        | Error Encrypt.Bad_public_key -> failwith "invalid public key"
      in
      let endpoint = Subs.endpoint sub in
      let headers =
        [ ("Authorization", Vapid.header key endpoint ~now); ("TTL", string_of_int ttl);
          ("Urgency", "high"); ("Content-Encoding", "aes128gcm");
          ("Content-Type", "application/octet-stream") ]
      in
      H.post ~url:(Endpoint.to_string endpoint) ~headers ~body

    let send_all ~random ~key ~now ~stored subs message =
      let outcomes =
        List.map
          (fun sub ->
            match send ~random ~key ~now sub message with
            | exception _ -> (sub, Failed)
            | 0 -> (sub, Unreachable)
            | status when List.mem status gone -> (sub, Dropped status)
            | status when status >= 200 && status < 300 -> (sub, Sent)
            | status -> (sub, Refused status))
          subs
      in
      let stored =
        List.fold_left
          (fun st (sub, o) ->
            match o with
            | Dropped _ -> fst (Subs.remove st (Endpoint.to_string (Subs.endpoint sub)))
            | _ -> st)
          stored outcomes
      in
      ( List.map snd outcomes,
        List.length (List.filter (fun (_, o) -> o = Sent) outcomes),
        stored )
  end
end

(* ---------------------------------------------------------------- files *)

module Files = struct
  let urandom n =
    let ic = open_in_bin "/dev/urandom" in
    Fun.protect ~finally:(fun () -> close_in_noerr ic) (fun () -> really_input_string ic n)

  (* [load_subs] and [read_text] differ on purpose: a subscriptions file that
     cannot be read is an empty list (Python's [OSError] arm); a key file that
     cannot be read is never a reason to make a new key. *)
  let read_text path = try Ok (In_channel.with_open_bin path In_channel.input_all) with Sys_error _ as e -> Error e

  let rec mkdir_p dir =
    if dir <> "" && dir <> "/" && not (Sys.file_exists dir) then (
      mkdir_p (Filename.dirname dir);
      try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

  (* fsutil.atomic_write: the folder is made, a unique temporary file next to the
     target is written, flushed, given the mode, and renamed over it *)
  let write_atomic path text =
    mkdir_p (Filename.dirname path);
    let rec create attempt =
      let tmp = Printf.sprintf "%s.%s.tmp" path (String.concat "" (List.init 6 (fun i -> Printf.sprintf "%02x" (Char.code (urandom 6).[i])))) in
      match Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600 with
      | fd -> (tmp, fd)
      | exception Unix.Unix_error (Unix.EEXIST, _, _) when attempt < 10 -> create (attempt + 1)
    in
    let tmp, fd = create 0 in
    let oc = Unix.out_channel_of_descr fd in
    (try
       output_string oc text;
       flush oc;
       Unix.fsync fd;
       close_out oc;
       Unix.chmod tmp 0o600;
       Unix.rename tmp path
     with e ->
       (* the channel owns the descriptor; the temporary file is removed on
          every failure, as fsutil.atomic_write does *)
       (try close_out_noerr oc with _ -> ());
       (try Sys.remove tmp with Sys_error _ -> ());
       raise e)

  let load_subs path = match read_text path with Ok t -> Subs.of_text t | Error _ -> []
  let save_subs path subs = write_atomic path (Subs.to_text subs)

  let vapid_key ~random path =
    if Sys.file_exists path then
      match read_text path with Ok pem -> Vapid_key.of_pem pem | Error _ -> Error `Unreadable_key
    else
      let key = Vapid_key.generate ~random in
      write_atomic path (Vapid_key.to_pem key);
      Ok key
end

(* ------------------------------------------------- answering buttons *)

module Actions = struct
  type entry = { id : string; ask_id : Y.t; choices : Y.t list; exp : float }
  type t = { mutable entries : (string * entry) list }

  let create () = { entries = [] }
  let ttl = 600.
  let size t = List.length t.entries

  let with_actions t ~enabled ~now ~token ~message ~session =
    if not enabled then message
    else
      let agent = match Jx.get "agent" session with `Assoc _ as a -> a | _ -> `Assoc [] in
      match (Jx.get "choices" agent, Jx.get "ask_id" agent, Jx.get "id" session) with
      | `List (_ :: _ as choices), ask_id, `String id
        when Jx.get "kind" session = `String "mesh"
             && Jx.get "status" agent = `String "waiting"
             && Jx.get "waiting_for" agent = `String "input needed"
             && Jx.truthy ask_id ->
          t.entries <- List.filter (fun (_, e) -> not (e.exp < now)) t.entries;
          let tok = token () in
          t.entries <- List.remove_assoc tok t.entries @ [ (tok, { id; ask_id; choices; exp = now +. ttl }) ];
          let first_two = List.filteri (fun i _ -> i < 2) choices in
          let fields = match message with `Assoc l -> l | _ -> [] in
          let drop k l = List.filter (fun (k', _) -> k' <> k) l in
          `Assoc
            (drop "actions" (drop "token" fields)
            @ [ ("token", `String tok);
                ( "actions",
                  `List
                    (List.mapi
                       (fun i label -> `Assoc [ ("action", `String (string_of_int i)); ("title", label) ])
                       first_two) ) ])
      | _ -> message

  type refusal = Gone | Bad_action | Not_waiting

  let status = function Gone -> 410 | Bad_action -> 400 | Not_waiting -> 409

  let message = function
    | Gone -> "Action expired: open the session"
    | Bad_action -> "Invalid action"
    | Not_waiting -> "The session is no longer waiting for this answer: open it"

  (* int(value) for the JSON values a body can hold; what int() raises on
     (None, containers, text that is no integer) is an invalid action *)
  let py_int_of = function
    | `Int n -> Some n
    | `Bool b -> Some (if b then 1 else 0)
    | `Float f when Float.is_finite f && Float.abs f < 4e18 -> Some (int_of_float f)
    | `Float f when Float.is_finite f -> Some min_int
    | `String s -> (
        let s = String.trim s in
        let n = String.length s in
        let start = if n > 0 && (s.[0] = '-' || s.[0] = '+') then 1 else 0 in
        let digit i = i >= 0 && i < n && s.[i] >= '0' && s.[i] <= '9' in
        let ok = ref (n > start && digit start && digit (n - 1)) in
        String.iteri (fun i c -> if i >= start && not (digit i || (c = '_' && digit (i - 1) && digit (i + 1))) then ok := false) s;
        if not !ok then None
        else
          (* out of range: no choice (Python's int is unbounded and no index matches) *)
          let digits = String.concat "" (String.split_on_char '_' (String.sub s start (n - start))) in
          match int_of_string_opt ("0u" ^ digits) with
          | Some v when v >= 0 -> Some (if s.[0] = '-' then -v else v)
          | _ -> Some min_int)
    | _ -> None

  let redeem t ~now ~token ~action =
    let entry = List.assoc_opt token t.entries in
    t.entries <- List.remove_assoc token t.entries;
    match entry with
    | None -> Error Gone
    | Some e when e.exp < now -> Error Gone
    | Some e -> (
        match py_int_of action with
        | Some i when i >= 0 && i < min 2 (List.length e.choices) -> Ok (e, i)
        | _ -> Error Bad_action)

  let confirm e mesh =
    let session = List.find_opt (fun s -> Jx.get "id" s = `String e.id) mesh in
    let agent = match session with Some s -> ( match Jx.get "agent" s with `Assoc _ as a -> a | _ -> `Assoc []) | None -> `Assoc [] in
    if
      Jx.get "status" agent = `String "waiting"
      && Jx.get "waiting_for" agent = `String "input needed"
      && Jx.get "ask_id" agent = e.ask_id
    then Ok ()
    else Error Not_waiting
end

let deliveries ~message ~with_actions event subs =
  List.filter_map
    (fun detail ->
      let group = List.filter (fun s -> Subs.detail s = detail) subs in
      if group = [] then None
      else
        let m = message event detail in
        Some ((if detail then with_actions m else m), group))
    [ false; true ]
