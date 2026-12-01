/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* Copyright (c) 2026 Atacama <contact@atacama.tech> */

/* What the command-line clients need from the terminal and the kernel and the OCaml
   standard library does not give: the window size (os.get_terminal_size), raw mode as
   Python's tty.setraw sets it (it also clears IEXTEN, which Unix.terminal_io cannot
   express), the monotonic clock, and a blocking BSD flock(2) (the one organize.py takes
   on mesh.json.lock; Unix.lockf is a POSIX record lock, which does not exclude it). */

#include <errno.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include <caml/alloc.h>
#include <caml/fail.h>
#include <caml/memory.h>
#include <caml/mlvalues.h>
#include <caml/signals.h>
#include <caml/unixsupport.h>

CAMLprim value mesh_session_cli_monotonic(value unit)
{
  struct timespec now;
  (void)unit;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return caml_copy_double((double)now.tv_sec + (double)now.tv_nsec / 1e9);
}

/* (rows, columns) of the terminal on [fd]; raises Unix_error (ENOTTY...) as ioctl fails. */
CAMLprim value mesh_session_cli_winsize(value fd)
{
  CAMLparam1(fd);
  CAMLlocal1(pair);
  struct winsize size;
  if (ioctl(Int_val(fd), TIOCGWINSZ, &size) == -1)
    uerror("ioctl", Nothing);
  pair = caml_alloc_tuple(2);
  Store_field(pair, 0, Val_int(size.ws_row));
  Store_field(pair, 1, Val_int(size.ws_col));
  CAMLreturn(pair);
}

/* tty.setraw(fd): returns the previous attributes, to give back to _restore. */
CAMLprim value mesh_session_cli_raw(value fd)
{
  CAMLparam1(fd);
  CAMLlocal1(saved);
  struct termios mode, raw;
  if (tcgetattr(Int_val(fd), &mode) == -1)
    uerror("tcgetattr", Nothing);
  raw = mode;
  raw.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
  raw.c_oflag &= ~OPOST;
  raw.c_cflag &= ~(CSIZE | PARENB);
  raw.c_cflag |= CS8;
  raw.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
  raw.c_cc[VMIN] = 1;
  raw.c_cc[VTIME] = 0;
  if (tcsetattr(Int_val(fd), TCSAFLUSH, &raw) == -1)
    uerror("tcsetattr", Nothing);
  saved = caml_alloc_string(sizeof mode);
  memcpy(Bytes_val(saved), &mode, sizeof mode);
  CAMLreturn(saved);
}

/* termios.tcsetattr(fd, TCSADRAIN, saved). */
CAMLprim value mesh_session_cli_restore(value fd, value saved)
{
  struct termios mode;
  if (caml_string_length(saved) != sizeof mode)
    caml_invalid_argument("mesh_session_cli_restore");
  memcpy(&mode, Bytes_val(saved), sizeof mode);
  if (tcsetattr(Int_val(fd), TCSADRAIN, &mode) == -1)
    uerror("tcsetattr", Nothing);
  return Val_unit;
}

/* fcntl.flock(fd, LOCK_EX): blocks, released when the descriptor is closed. */
CAMLprim value mesh_session_cli_flock(value fd)
{
  int status, error;
  int descriptor = Int_val(fd);
  caml_enter_blocking_section();
  do {
    status = flock(descriptor, LOCK_EX);
    error = errno;
  } while (status == -1 && error == EINTR);
  caml_leave_blocking_section();
  if (status == -1) {
    errno = error;
    uerror("flock", Nothing);
  }
  return Val_unit;
}
