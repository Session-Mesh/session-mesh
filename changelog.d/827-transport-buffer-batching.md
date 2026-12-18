---
kind: changed
---
- **Queued WebSocket frames are flushed in small batches.** This reduces output writes during
  bursts while preserving immediate flushes when the queue drains.
