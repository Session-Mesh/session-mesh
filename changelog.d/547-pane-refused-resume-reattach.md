---
kind: fixed
---
- **A terminal pane no longer stops showing output after its connection drops.** When the PTY
  host refused to resume the pane's input actor, because it still held the previous attachment
  of a socket it had not seen close (for example after a network change), the pane kept its
  last screen until the page was reloaded. A pane with no retained input and no unfinished
  draft now opens one fresh actor by itself.
