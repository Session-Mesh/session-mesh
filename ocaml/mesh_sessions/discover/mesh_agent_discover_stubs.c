/******************************************************************************/
/*                                                                            */
/* SPDX-License-Identifier: AGPL-3.0-or-later                                 */
/* Copyright (c) 2026 Atacama <contact@atacama.tech>                          */
/*                                                                            */
/******************************************************************************/

/* stat(2) and fstat(2) with the modification time as Python's os.stat gives
   it (sec + nsec * 1e-9, which OCaml's Unix.stat does not compute the same
   way), and sysconf(_SC_CLK_TCK), Python's os.sysconf("SC_CLK_TCK"). */
#include <sys/stat.h>
#include <unistd.h>

#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <caml/signals.h>

/* kind: 0 regular, 1 directory, 2 anything else */
static value discover_stat_result(struct stat *st)
{
  CAMLparam0();
  CAMLlocal3(fields, seconds, result);
  long long sec, nsec;
#ifdef __APPLE__
  sec = (long long)st->st_mtimespec.tv_sec;
  nsec = (long long)st->st_mtimespec.tv_nsec;
#else
  sec = (long long)st->st_mtim.tv_sec;
  nsec = (long long)st->st_mtim.tv_nsec;
#endif
  seconds = caml_copy_double((double)sec + (double)nsec * 1e-9);
  fields = caml_alloc_tuple(6);
  Store_field(fields, 0, Val_long(st->st_dev));
  Store_field(fields, 1, Val_long(st->st_ino));
  Store_field(fields, 2, Val_long(st->st_size));
  Store_field(fields, 3, Val_long(sec * 1000000000LL + nsec));
  Store_field(fields, 4, seconds);
  Store_field(fields, 5, Val_int(S_ISREG(st->st_mode) ? 0 : S_ISDIR(st->st_mode) ? 1 : 2));
  result = caml_alloc_some(fields);
  CAMLreturn(result);
}

CAMLprim value mesh_agent_discover_stat(value path, value follow)
{
  CAMLparam2(path, follow);
  struct stat st;
  char *copy;
  int failed;

  if (!caml_string_is_c_safe(path))
    CAMLreturn(Val_none);
  copy = caml_stat_strdup(String_val(path));
  int follows = Bool_val(follow);
  caml_enter_blocking_section();
  failed = (follows ? stat(copy, &st) : lstat(copy, &st)) != 0;
  caml_leave_blocking_section();
  caml_stat_free(copy);
  if (failed)
    CAMLreturn(Val_none);
  CAMLreturn(discover_stat_result(&st));
}

CAMLprim value mesh_agent_discover_fstat(value fd)
{
  CAMLparam1(fd);
  struct stat st;
  int failed;
  int descriptor = Int_val(fd);

  caml_enter_blocking_section();
  failed = fstat(descriptor, &st) != 0;
  caml_leave_blocking_section();
  if (failed)
    CAMLreturn(Val_none);
  CAMLreturn(discover_stat_result(&st));
}

CAMLprim value mesh_agent_discover_clk_tck(value unit)
{
  CAMLparam1(unit);
  long hz = sysconf(_SC_CLK_TCK);
  CAMLreturn(Val_long(hz));
}
