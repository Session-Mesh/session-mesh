/* SPDX-License-Identifier: AGPL-3.0-or-later
 * Copyright (c) 2026 Atacama <contact@atacama.tech> */
#include <caml/alloc.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <stdint.h>
#include <time.h>

CAMLprim value mesh_profile_thread_cpu_ns(value unit) {
  CAMLparam1(unit);
  int64_t ns = -1;
#ifdef CLOCK_THREAD_CPUTIME_ID
  struct timespec ts;
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts) == 0)
    ns = (int64_t)ts.tv_sec * INT64_C(1000000000) + ts.tv_nsec;
#endif
  CAMLreturn(caml_copy_int64(ns));
}
