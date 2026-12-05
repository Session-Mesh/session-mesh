/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* Copyright (c) 2026 Atacama <contact@atacama.tech> */

/* The session and process-group identifiers of the calling process, which the
   OCaml Unix library does not expose. For the PTY probe child of
   pty_capability only. */

#include <sys/types.h>
#include <unistd.h>
#include <caml/mlvalues.h>

CAMLprim value pty_capability_getsid(value unit)
{
  (void)unit;
  return Val_long((long)getsid(0));
}

CAMLprim value pty_capability_getpgrp(value unit)
{
  (void)unit;
  return Val_long((long)getpgrp());
}
