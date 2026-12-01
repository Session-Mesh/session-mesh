/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* The pid of the process at the other end of a connected Unix socket
   (SO_PEERCRED), as ptyhost.host_identity reads it. -1 when unknown or
   outside Linux. */

#define _GNU_SOURCE
#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <sys/socket.h>
#include <sys/types.h>

#ifdef __linux__
#include <sys/un.h>
#endif

value mesh_front_listing_peer_pid(value fd) {
#ifdef __linux__
  struct ucred cred;
  socklen_t len = sizeof(cred);
  if (getsockopt(Int_val(fd), SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0
      || len != sizeof(cred))
    return Val_int(-1);
  return Val_int(cred.pid);
#else
  (void)fd;
  return Val_int(-1);
#endif
}

/* (pid, uid) of the peer of a connected Unix socket (SO_PEERCRED), as
   accountswitch.read_opencode_route reads them; (-1, -1) when unknown or
   outside Linux. */
value mesh_front_listing_peer_credentials(value fd) {
  value pair = caml_alloc_tuple(2);
#ifdef __linux__
  struct ucred cred;
  socklen_t len = sizeof(cred);
  if (getsockopt(Int_val(fd), SOL_SOCKET, SO_PEERCRED, &cred, &len) == 0
      && len == sizeof(cred)) {
    Store_field(pair, 0, Val_int(cred.pid));
    Store_field(pair, 1, Val_int(cred.uid));
    return pair;
  }
#else
  (void)fd;
#endif
  Store_field(pair, 0, Val_int(-1));
  Store_field(pair, 1, Val_int(-1));
  return pair;
}
