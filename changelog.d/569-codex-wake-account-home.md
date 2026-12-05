---
kind: fixed
---
- **The Codex queue wake runs under the session's own account.** With `mesh-web` in front,
  `codex queue` gets the Codex home of the account the session was launched under: the default
  home, or the folder the declared alias gives. A session whose alias is not declared, or whose
  Codex runs under another folder, is not woken and its messages wait in the inbox. See
  [Waking Codex with codex queue](docs/operations.md#waking-codex-with-codex-queue).
