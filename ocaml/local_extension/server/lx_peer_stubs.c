/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* The user id and process id of a connected Unix socket's peer, which OCaml's
   Unix module does not read. The user id comes from SO_PEERCRED on Linux and
   from getpeereid() on macOS and the BSDs; -1 when it cannot be read or on a
   system with neither, and the caller then refuses the connection. The
   process id is read on Linux only (-1 elsewhere): it is shown to the
   operator, never trusted. */

#define _GNU_SOURCE
#define CAML_NAME_SPACE
#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

value mesh_lx_peer_credentials(value fd)
{
  CAMLparam1(fd);
  CAMLlocal1(result);
  long uid = -1, pid = -1;
#if defined(SO_PEERCRED) && defined(__linux__)
  struct ucred cred;
  socklen_t len = sizeof cred;
  if (getsockopt(Int_val(fd), SOL_SOCKET, SO_PEERCRED, &cred, &len) == 0
      && len == sizeof cred) {
    uid = (long)cred.uid;
    pid = (long)cred.pid;
  }
#elif defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) \
    || defined(__NetBSD__) || defined(__DragonFly__)
  uid_t euid;
  gid_t egid;
  if (getpeereid(Int_val(fd), &euid, &egid) == 0)
    uid = (long)euid;
#else
  (void)fd;
#endif
  result = caml_alloc_tuple(2);
  Store_field(result, 0, Val_long(uid));
  Store_field(result, 1, Val_long(pid));
  CAMLreturn(result);
}
