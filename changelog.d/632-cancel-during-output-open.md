---
kind: fixed
---
- **A local extension `cancel` sent while `output.open` waits for the PTY host ends that stream.**
  The request now ends with `cancelled` and no data frame, the host's observation is released, and
  the `cancel` is answered after that final frame; before, it was answered at once and the stream
  was admitted afterwards. A `cancel` of a stream the host had just ended, whose final frame was still
  waiting behind another stream's output, now ends it with `cancelled` too, not `ended`. See
  [Output streams](docs/local-extension.md#output-streams).
