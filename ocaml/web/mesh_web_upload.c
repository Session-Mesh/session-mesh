/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* A directory opened as server.py's _private_dir opens it (O_DIRECTORY,
   O_NOFOLLOW, O_CLOEXEC), which OCaml's Unix module cannot ask: a symbolic
   link in the place of the directory raises ELOOP, a file ENOTDIR. */

#define CAML_NAME_SPACE
#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <caml/signals.h>
#include <caml/unixsupport.h>
#include <caml/osdeps.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>

CAMLprim value mesh_web_open_dir_nofollow(value path)
{
  CAMLparam1(path);
  int fd;
  char *p;
  caml_unix_check_path(path, "open");
  p = caml_stat_strdup(String_val(path));
  caml_enter_blocking_section();
  fd = open(p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  caml_leave_blocking_section();
  caml_stat_free(p);
  if (fd == -1) caml_uerror("open", path);
  CAMLreturn(Val_int(fd));
}
