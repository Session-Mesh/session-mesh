---
kind: fixed
---
- **A source install without `bin/mesh-event` reports agent state through the native program.**
  The agents' state hook falls back to the `mesh-event` of the opam switch when the checkout has
  none, and the installer warns when neither exists, naming the command that builds it.
