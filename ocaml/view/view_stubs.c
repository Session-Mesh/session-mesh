/* SPDX-License-Identifier: AGPL-3.0-or-later
   Copyright (c) 2026 Atacama <contact@atacama.tech>

   The two system calls of view.py that OCaml's Unix module lacks:

   - open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC), as
     view._nofollow (Python's os.open makes the descriptor non-inheritable);
   - macOS's fcntl(F_GETPATH), as view._descriptor_is. Elsewhere it answers
     None; Linux reads /proc/self/fd/N from OCaml.

   Errors from open are raised as Unix.Unix_error. */

#define CAML_NAME_SPACE
#include <caml/alloc.h>
#include <caml/fail.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <caml/signals.h>
#include <caml/unixsupport.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/param.h>
#endif

value mesh_view_open_nofollow(value path)
{
  CAMLparam1(path);
  char *name;
  int fd;
  if (!caml_string_is_c_safe(path))
    unix_error(ENOENT, "open", path);
  name = caml_stat_strdup(String_val(path));
  caml_enter_blocking_section();
  fd = open(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  caml_leave_blocking_section();
  caml_stat_free(name);
  if (fd == -1)
    uerror("open", path);
  CAMLreturn(Val_int(fd));
}

value mesh_view_descriptor_name(value fd)
{
  CAMLparam1(fd);
  CAMLlocal2(name, some);
#ifdef __APPLE__
  char buffer[MAXPATHLEN];
  memset(buffer, 0, sizeof buffer);
  if (fcntl(Int_val(fd), F_GETPATH, buffer) == -1)
    CAMLreturn(Val_none);
  name = caml_alloc_initialized_string(strnlen(buffer, sizeof buffer), buffer);
  some = caml_alloc_some(name);
  CAMLreturn(some);
#else
  (void)fd;
  (void)name;
  (void)some;
  CAMLreturn(Val_none);
#endif
}

/* os.stat(path).st_mtime as (seconds, nanoseconds), symbolic links followed;
   raises Unix_error. Kept apart: seconds times 10^9 overflows 64 bits past
   the year 2262, where Python's st_mtime_ns (an unbounded int) does not. */
value mesh_view_mtime(value path)
{
  CAMLparam1(path);
  CAMLlocal1(pair);
  int64_t sec;
  long nsec;
  struct stat st;
  char *name;
  int r;
  if (!caml_string_is_c_safe(path))
    unix_error(ENOENT, "stat", path);
  name = caml_stat_strdup(String_val(path));
  caml_enter_blocking_section();
  r = stat(name, &st);
  caml_leave_blocking_section();
  caml_stat_free(name);
  if (r == -1)
    uerror("stat", path);
#ifdef __APPLE__
  sec = (int64_t)st.st_mtimespec.tv_sec;
  nsec = st.st_mtimespec.tv_nsec;
#else
  sec = (int64_t)st.st_mtim.tv_sec;
  nsec = st.st_mtim.tv_nsec;
#endif
  pair = caml_alloc_tuple(2);
  Store_field(pair, 0, caml_copy_int64(sec));
  Store_field(pair, 1, Val_long(nsec));
  CAMLreturn(pair);
}

value mesh_view_platform(value unit)
{
  (void)unit;
#if defined(__linux__)
  return Val_int(0);
#elif defined(__APPLE__)
  return Val_int(1);
#else
  return Val_int(2);
#endif
}
