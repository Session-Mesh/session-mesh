---
kind: fixed
---
- **A terminal pane no longer keeps a retained-input banner after a lost delivery receipt.** When
  the receipt of a write is lost (for example across a web service restart), the pane drops its
  retained copy by itself once the attachment is confirmed and continues on a fresh input
  attachment. The input is never sent again; unsent text goes back to the editor when it can,
  otherwise a short notice says it was not sent.
