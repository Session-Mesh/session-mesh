---
kind: internal
---
- **A maintainer can publish a second nightly on the same day.** A manual run of `nightly.yml`
  with `force` tags `v<next minor>.0-nightly.<YYYYMMDD>.<N>` once that day's nightly is released,
  with the same CI gate and attestations. See
  [Nightly pre-releases](docs/development.md#nightly-pre-releases).
