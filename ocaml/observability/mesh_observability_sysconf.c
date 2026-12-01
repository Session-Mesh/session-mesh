/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* Copyright (c) 2026 Atacama <contact@atacama.tech> */

/* os.sysconf("SC_PAGE_SIZE") and os.sysconf("SC_CLK_TCK"), and sys.platform == "linux". */
#include <caml/mlvalues.h>
#include <unistd.h>

/* -1 when the system cannot say */
value mesh_observability_page_size(value unit) {
  long v = sysconf(_SC_PAGESIZE);
  return Val_long(v);
}

value mesh_observability_clk_tck(value unit) {
  long v = sysconf(_SC_CLK_TCK);
  return Val_long(v);
}

value mesh_observability_is_linux(value unit) {
#ifdef __linux__
  return Val_true;
#else
  return Val_false;
#endif
}
