# Switching the web server to mesh-web, and back

> **Historical.** `server.py` is retired: `mesh-web` is the only web server, with no Python process behind it, so
> there is no pair to switch to or roll back from. This runbook is kept as the record of how installations moved to
> `mesh-web`. Its rehearsal test, `tests/web-front-pair-drain-rollback.test.ts`, was removed with `server.py`; the
> commands below are not checked any more and must not be run on a current installation.

This runbook moves one installation from `server.py` on its own to the pair `mesh-web` + `server.py` behind it, and
back again, without running an approved session action twice and without losing track of one that was cut short. It
is for the operator of that installation. Each direction takes a few minutes; the sessions in the PTY host keep
running throughout, and the web interface is unavailable between the stop of one side and the start of the other.

The procedure is rehearsed on a scratch configuration by `tests/web-front-pair-drain-rollback.test.ts`, which runs the
shell functions of [The helper functions](#the-helper-functions) word for word (see [What the rehearsal
checks](#what-the-rehearsal-checks)).

## How ownership works

One process at a time owns the configuration directory's state: the session-request store
(`session-requests.sqlite3`), the listing's files, push, agent mail wakes and the History index. Today the owner is
`server.py` on its own. In the pair, `mesh-web` owns all of it and `server.py` behind it (`MESH_FRONT=1`,
`MESH_FRONT_OWNS_STATE=1`) binds only the six `/api/transcribe*` routes on its socket, with dictation disabled: `mesh-web` answers sign-in and
serves dictation itself, with its own worker, see
[`ocaml/README.md`, "mesh-web (front server)"](../ocaml/README.md#mesh-web-front-server).

The store enforces this. Its owner holds an exclusive, non-blocking `flock` on `session-requests.sqlite3.lock` for its
whole life; the lock goes away with the process, so a crash leaves nothing to clear. A second owner, `mesh-web` or a
`server.py` on its own, exits at once with one line:

```text
session-mesh: refusing to start: another process owns the session-request store (lock <configuration directory>/session-requests.sqlite3.lock is held)
```

Its exit status is 75 (`EX_TEMPFAIL`) with the pair installers (A2), and their units do not restart on it
(`RestartPreventExitStatus=75` on Linux). Before them it is 1, the status of every other start failure. Either way,
the line in the journal names the cause.

### What a stop does to a session action

When the owner opens the store, it marks every request still `executing` as `execution_unknown` (the restart
barrier): the action may or may not have happened, and it is never run again. On SIGTERM, the owner cancels the
executions in progress and waits for them for at most 10 seconds; a cancelled execution stays `executing` and becomes
`execution_unknown` at the next start. A request that is approved but not yet begun stays approved and runs once at the
next start, on whichever side owns the store then, unless it expired meanwhile. The drain waits for these too, so
none is left at a switch. After SIGTERM, a decision is refused with 503 and writes nothing.

There is no switch that closes admission while the server runs. Only the owner's signed-in browser approves a request
(the decision route and the operator account switch), so **the operator closes admission by not approving anything**
during the drain. Agents may still ask: their requests stay `pending` in the store and are carried over to the other
side.

## Before you start

- The `mesh-web` program is installed. With the pair installers (A2), `install.sh --pair enable` (`./mesh pair enable`
  in a bundle) writes and starts the pair's units, and `install.sh --pair disable` goes back; `install.sh --pair
  status` shows the mode and each unit's state. The unit names are set once at the top of [The helper
  functions](#the-helper-functions):

  | Mode | Linux units | macOS agents |
  |---|---|---|
  | `server.py` on its own | `session-mesh.service` | `io.session-mesh.web` |
  | the pair | `session-mesh-web.service` (`mesh-web`), `session-mesh-backend.service` (`server.py` behind it) | `io.session-mesh.front`, `io.session-mesh.backend` |

  The commands below use `systemctl`. On macOS, use `install.sh --pair status` where they call `systemctl
  is-active`; the helper functions work unchanged.
- `python3` is on `PATH`: the helper functions use it to read the store and probe the lock. It is the interpreter
  `server.py` already needs.
- You are signed in to the interface in one browser tab, and no other tab or device of yours will approve a request
  during the switch.
- You run the commands as the user that owns the installation, in a shell where `MESH_CONF_DIR` is unset or set to
  the same value as in the units.

## The helper functions

Paste this block into the shell you will use for the whole procedure. It defines the paths, the port, the unit names and
five functions; it changes nothing.

```sh
# rehearsed: helpers
CONF="${MESH_CONF_DIR:-$HOME/.config/session-mesh}"
STORE="$CONF/session-requests.sqlite3"
STANDALONE_UNIT="${STANDALONE_UNIT:-session-mesh.service}"   # server.py on its own
WEB_UNIT="${WEB_UNIT:-session-mesh-web.service}"             # mesh-web
BACKEND_UNIT="${BACKEND_UNIT:-session-mesh-backend.service}" # server.py behind mesh-web
PORT="${MESH_PORT:-7690}"

# The requests approved or executing, one per line (id, action, state). Status 0 when there is none.
mesh_inflight() {
  [ -e "$STORE" ] || return 0
  python3 -c '
import pathlib, sqlite3, sys
db = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
rows = db.execute("SELECT id, action, state FROM session_requests WHERE state IN (?, ?, ?, ?, ?, ?, ?)",
                  ("approved", "approved_options_v1", "settings_approved", "native_approved",
                   "executing", "settings_executing", "native_executing")).fetchall()
for row in rows:
    print(*row)
sys.exit(1 if rows else 0)' "$STORE"
}

# "free" (status 0) when no process holds the store's owner lock, "held" (status 1) otherwise.
mesh_lock_free() {
  python3 -c '
import fcntl, os, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
except FileNotFoundError:
    print("free"); sys.exit(0)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("held"); sys.exit(1)
print("free")' "$STORE.lock"
}

# Wait until no request is approved or executing, for at most $1 seconds (300 by default).
# Status 1 on timeout, after printing the requests still in flight.
mesh_drain() {
  deadline=$(( $(date +%s) + ${1:-300} ))
  while ! mesh_inflight >/dev/null; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "drain: timed out; still approved or executing:"
      mesh_inflight
      return 1
    fi
    sleep 2
  done
  echo "drain: nothing approved or executing"
}

# Wait until the web port accepts, for at most $1 seconds (60 by default). Both servers open the store
# before they bind the port, so the store's owner is settled once this returns 0.
mesh_wait_port() {
  python3 -c '
import socket, sys, time
deadline = time.monotonic() + float(sys.argv[2])
while True:
    try:
        socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=1).close()
        print("listening"); sys.exit(0)
    except OSError:
        if time.monotonic() >= deadline:
            print("not listening"); sys.exit(1)
        time.sleep(0.5)' "$PORT" "${1:-60}"
}

# The requests that ended execution_unknown at or after $1 (seconds since the epoch), one per line (id, action).
mesh_unknown_since() {
  python3 -c '
import pathlib, sqlite3, sys
db = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
for row in db.execute("SELECT id, action FROM session_requests WHERE state = ? AND terminal_at >= ?",
                      ("execution_unknown", float(sys.argv[2]))):
    print(*row)' "$STORE" "$1"
}
```

`mesh_inflight` and `mesh_unknown_since` open the database read-only; they can run while the owner has it open.
`mesh_lock_free` takes the lock for an instant when it is free and releases it at once: run it only while no server is
starting, never right after a start command (use `mesh_wait_port` first).

## Switch from server.py to the pair

1. **Check the starting point.**

   ```sh
   systemctl --user is-active "$STANDALONE_UNIT" "$WEB_UNIT" "$BACKEND_UNIT"
   mesh_lock_free
   ```

   Expected: `active`, `inactive`, `inactive`, then `held` (the running `server.py` owns the store). Anything else:
   stop here and find out which process runs.

2. **Close admission.** Approve nothing from now on until step 6. Requests the agents ask meanwhile wait as
   `pending`.

3. **Drain.**

   ```sh
   mesh_drain 300
   ```

   Expected: `drain: nothing approved or executing`. A restart or a create usually ends within a minute.

   **Abort point.** On a timeout, the function lists the requests still in flight. Either run `mesh_drain` again, or
   accept that each request listed as `executing` will end `execution_unknown`: write down its id and action now, and
   go on. An `approved` request listed is not lost: it runs once when the pair starts.

4. **Switch.** Note the time first; it marks the stop for step 5.

   ```sh
   T0=$(date +%s)
   ```

   With the pair installers (A2), one command stops `server.py`, waits until the store's lock is free (up to 15 s, and
   starts nothing while it is held), starts the backend then `mesh-web`, and checks the port; if the port does not
   answer, it starts `server.py` again and says so:

   ```sh
   ./install.sh --pair enable        # from the install's directory; ./mesh pair enable in a bundle
   ```

   By hand, with the same checks:

   ```sh
   systemctl --user disable --now "$STANDALONE_UNIT"
   mesh_lock_free
   systemctl --user enable --now "$BACKEND_UNIT" "$WEB_UNIT"
   ```

   `mesh_lock_free` must say `free` before the start. `held` means another process owns the store (a second
   `server.py`, a `mesh-web` started by hand): start nothing; find the process (`fuser -v "$STORE.lock"` where
   available) and stop it first.

5. **Check the switch.**

   ```sh
   mesh_wait_port
   systemctl --user is-active "$BACKEND_UNIT" "$WEB_UNIT"
   mesh_lock_free
   mesh_unknown_since "$T0"
   ```

   Expected: `listening`, `active` twice, `held` (`mesh-web` owns the store), and for `mesh_unknown_since` exactly the
   requests you wrote down at step 3 (nothing when the drain completed). If the web unit failed, read its journal
   (`journalctl --user -u "$WEB_UNIT" -n 50`): a `refusing to start` line means another process took the lock. To
   give up here, go to [Roll back](#roll-back-from-the-pair-to-serverpy).

6. **Reopen admission** and run the [verification checklist](#verification-checklist).

## Roll back from the pair to server.py

The rollback is the switch in reverse, with the same drain.

1. **Check the starting point**, close admission and drain on `mesh-web`:

   ```sh
   systemctl --user is-active "$WEB_UNIT" "$BACKEND_UNIT" "$STANDALONE_UNIT"
   mesh_lock_free
   mesh_drain 300
   ```

   Expected: `active`, `active`, `inactive`, then `held`; a `free` here means the shell does not look at the
   configuration directory the units use (check `MESH_CONF_DIR`). Then the same drain output and abort point as
   step 3 above.

2. **Switch back.**

   ```sh
   T0=$(date +%s)
   ./install.sh --pair disable       # with the pair installers (A2); ./mesh pair disable in a bundle
   ```

   It stops `mesh-web` then `server.py`, waits for the lock as above, removes the pair's units and starts
   `server.py` on its own. By hand:

   ```sh
   systemctl --user disable --now "$WEB_UNIT" "$BACKEND_UNIT"
   mesh_lock_free
   systemctl --user enable --now "$STANDALONE_UNIT"
   ```

   `mesh_lock_free` must say `free` before the start; never start `server.py` while it is `held`. `mesh-web` exits
   within about 10 seconds of SIGTERM; when it needs longer to cancel an execution, it exits with status 1 and the
   line `mesh-web: session actions still running 10 s after SIGTERM; exiting` (with the pair installers, its unit
   allows 30 s to stop).

3. **Check the switch.**

   ```sh
   mesh_wait_port
   systemctl --user is-active "$STANDALONE_UNIT"
   mesh_lock_free
   mesh_unknown_since "$T0"
   ```

   Expected: `listening`, `active`, `held`, and the requests you wrote down at step 1.

4. **Reopen admission** and run the [verification checklist](#verification-checklist).

### What server.py reads after a rollback

For the state below, `mesh-web` writes the same files in the same formats as `server.py` (its OCaml modules are ports
of the Python ones), so `server.py` started again finds what `mesh-web` wrote. The rehearsal checks the first three
rows end to end; the others were compared in the code.

| State | File | After the rollback |
|---|---|---|
| Session requests | `session-requests.sqlite3` | Read: same schema and triggers. Pending and claimed requests stay in the approval queue, completed ones stay completed, an execution cut short is `execution_unknown`, an approved one runs once. |
| Push subscriptions | `push.json`, `vapid.pem` | Read: subscriptions added through `mesh-web`, and each device's notification choice, keep working. |
| History | `history.json`, `history.sqlite` (cache directory) | Read: both write the version 5 cache, and both drive the same `mesh-history` database. |
| Agent mail | `agent-mail.json`, the Claude wake lines | Read: same version 4 file and lock; same version 1 wake lines. |
| Identity registry | `session-identities.json` | Read: same version 1 entries. |
| Session listing | `sessions-snapshot.json`, `pending.json` | Read: the recovery snapshot, and the idle watcher's pending adoptions (an agent adopted before the switch is restarted when idle, as after any restart of `server.py`). |
| Account switches | `switch-fences/` | Read: same evidence files, released by `recover-fence`. |
| Sign-in | `token`, `cookie-generation` | Unchanged by `mesh-web`: the sign-in and sign-out routes are forwarded to `server.py` in the pair, so the browser stays signed in across both switches. |

### What is lost on a rollback

- An execution in progress at the stop: it ends `execution_unknown` and is not run again. Check its session by hand;
  for an account switch, the interface offers `recover-fence` to release the terminal.
- What only lives in the running server's memory: the terminals' connections (the browser reconnects), the current
  listing round and the event state the agents reported (rebuilt from their next events). The same holds for the
  switch to the pair, and for any restart of `server.py`.

For the files in the table, nothing written by `mesh-web` is lost or ignored by `server.py` on the rollback path.

## Verification checklist

Run it after each switch, signed in, with admission open again:

- [ ] The interface loads and lists every session that was running before the switch.
- [ ] A session's terminal opens and takes input.
- [ ] The approval queue shows the requests that were pending before the switch.
- [ ] `mesh_unknown_since "$T0"` lists only the requests written down during the drain.
- [ ] History lists past conversations.
- [ ] Dictation answers (served by `mesh-web`'s own worker in the pair, which reads `MESH_WHISPER_*` from its own environment: see [Whisper dictation](operations.md#whisper-dictation)).
- [ ] `mesh_lock_free` says `held`, and `journalctl --user -u <the unit you started> -n 50` holds no
  `refusing to start` line.

## What the rehearsal checks

`tests/web-front-pair-drain-rollback.test.ts` runs both directions on a scratch configuration directory, a free port,
a real native PTY host and fake Codex agents; it never touches an installed unit. It needs `MESH_WEB_CMD`,
`MESH_PTYHOST_CMD` and Linux (it reads `/proc`). It sources the block above and:

- with `server.py` on its own holding a pending request, a push subscription and a History listing, shows that
  `mesh-web` started beside it is refused (the line above, with status 75, or 1 before the pair installers), drains with `mesh_drain`, stops `server.py` and
  checks `mesh_lock_free`; every start is followed by `mesh_wait_port` before any check;
- starts the pair and checks that `mesh-web` serves the same pending request, subscription and History listing; runs
  the pending request through `mesh-web`, adds a subscription and leaves a new pending request;
- approves a restart, sends SIGTERM to `mesh-web` while it stops the agent, and checks that `mesh-web` exits by itself
  within 15 seconds, that `mesh_drain 0` then times out listing the request as `executing`, and that nothing is
  launched afterwards;
- rolls back to `server.py` on its own and checks that the cut execution is `execution_unknown` and reported by
  `mesh_unknown_since`, that the completed and pending requests, both subscriptions and the History listing are read,
  and that nothing runs again.

It runs the manual steps, not `install.sh --pair`; it does not check the units themselves, `systemctl`, or a real
browser.
