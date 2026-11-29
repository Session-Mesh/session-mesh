/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* stat with the modification time to the nanosecond, which OCaml's Unix
   module gives only as a float: aiohttp's ETag is st_mtime_ns in hex. */

#define CAML_NAME_SPACE
#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <caml/signals.h>
#include <caml/unixsupport.h>
#include <caml/osdeps.h>
#include <errno.h>
#include <sys/stat.h>

static value mesh_web_stat_result(const struct stat *st)
{
  CAMLparam0();
  CAMLlocal1(r);
  long nsec;
#ifdef __APPLE__
  nsec = st->st_mtimespec.tv_nsec;
#else
  nsec = st->st_mtim.tv_nsec;
#endif
  r = caml_alloc_tuple(4);
  Store_field(r, 0, Val_int(S_ISREG(st->st_mode) ? 0 : S_ISDIR(st->st_mode) ? 1 : 2));
  Store_field(r, 1, Val_long(st->st_size));
  Store_field(r, 2, Val_long(st->st_mtime));
  Store_field(r, 3, Val_long(nsec));
  CAMLreturn(r);
}

CAMLprim value mesh_web_stat(value path, value follow)
{
  CAMLparam2(path, follow);
  struct stat st;
  int ret;
  int f = Bool_val(follow);
  char *p;
  caml_unix_check_path(path, f ? "stat" : "lstat");
  p = caml_stat_strdup(String_val(path));
  caml_enter_blocking_section();
  ret = f ? stat(p, &st) : lstat(p, &st);
  caml_leave_blocking_section();
  caml_stat_free(p);
  if (ret == -1) caml_uerror(f ? "stat" : "lstat", path);
  CAMLreturn(mesh_web_stat_result(&st));
}

CAMLprim value mesh_web_fstat(value fd)
{
  CAMLparam1(fd);
  struct stat st;
  int ret;
  int d = Int_val(fd);
  caml_enter_blocking_section();
  ret = fstat(d, &st);
  caml_leave_blocking_section();
  if (ret == -1) caml_uerror("fstat", Nothing);
  CAMLreturn(mesh_web_stat_result(&st));
}

#include <sys/resource.h>

/* Raise the soft limit on open descriptors to the hard limit (at most
   65536) and return the soft limit in force. */
CAMLprim value mesh_web_raise_nofile(value unit)
{
  struct rlimit rl;
  (void)unit;
  if (getrlimit(RLIMIT_NOFILE, &rl) != 0) return Val_long(1024);
  rlim_t want = rl.rlim_max;
  if (want == RLIM_INFINITY || want > 65536) want = 65536;
  if (want > rl.rlim_cur) {
    rlim_t before = rl.rlim_cur;
    rl.rlim_cur = want;
    if (setrlimit(RLIMIT_NOFILE, &rl) != 0) rl.rlim_cur = before;
  }
  return Val_long((long)rl.rlim_cur);
}
