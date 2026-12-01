/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* The process id of a connected Unix socket's peer (SO_PEERCRED), which
   OCaml's Unix module does not read: ptyhost.host_identity on Linux. -1 when
   it cannot be read, or off Linux. */

#define _GNU_SOURCE
#define CAML_NAME_SPACE
#include <caml/mlvalues.h>
#include <caml/unixsupport.h>
#include <sys/socket.h>

value mesh_web_peer_pid(value fd)
{
#ifdef SO_PEERCRED
  struct ucred cred;
  socklen_t len = sizeof cred;
  if (getsockopt(Int_val(fd), SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0
      || len != sizeof cred)
    return Val_int(-1);
  return Val_int(cred.pid);
#else
  (void)fd;
  return Val_int(-1);
#endif
}
