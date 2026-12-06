/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* The readiness wait of History_db_process: poll(2) on one descriptor, which,
   unlike Unix.select, accepts a descriptor at or above FD_SETSIZE (the front
   raises its limit on open descriptors). */

#define CAML_NAME_SPACE
#include <errno.h>
#include <poll.h>

#include <caml/mlvalues.h>
#include <caml/signals.h>
#include <caml/unixsupport.h>

/* true when [fd] is ready for writing ([write]) or reading, or reports an
   error or a hang-up the next read or write sees; false when [timeout_ms]
   passes first. A failure of poll raises Unix.Unix_error (EINTR included). */
CAMLprim value mesh_history_poll(value fd, value write, value timeout_ms)
{
  struct pollfd entry;
  int ready, error;
  entry.fd = Int_val(fd);
  entry.events = Bool_val(write) ? POLLOUT : POLLIN;
  entry.revents = 0;
  int timeout = Int_val(timeout_ms);
  caml_enter_blocking_section();
  ready = poll(&entry, 1, timeout);
  error = errno;
  caml_leave_blocking_section();
  if (ready < 0) caml_unix_error(error, "poll", Nothing);
  return Val_bool(ready > 0);
}
