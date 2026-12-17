# SPDX-License-Identifier: AGPL-3.0-or-later
# The base image digest is the amd64 child manifest of ocaml/opam's Ubuntu 24.04 / OCaml 5.3 image.
FROM ocaml/opam:ubuntu-24.04-ocaml-5.3@sha256:851bee480b4128ba97129ab66056cb90321f373d5129fe66568b74e27d356ab3

USER root
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends \
      build-essential \
      libgmp-dev \
      libsqlite3-dev \
      libssl-dev \
      libzstd-dev \
      pkg-config \
    && rm -rf /var/lib/apt/lists/*

USER opam
WORKDIR /opt/session-deck

# Keep the expensive dependency layer stable across source edits. bootstrap.sh pins Dune,
# package versions, and Git sources; release-pins.sh pins the opam repository commit.
COPY --chown=opam:opam scripts/bootstrap.sh scripts/release-pins.sh ./scripts/
COPY --chown=opam:opam ocaml/dune-project ocaml/session_mesh.opam ./ocaml/
RUN MESH_OPAM_SWITCH=5.3 MESH_OPAM_SELECT_PINNED=1 bash scripts/bootstrap.sh --deps-only \
    && opam clean --all-switches --download-cache --logs --repo-cache --yes

WORKDIR /workspace/ocaml
ENTRYPOINT ["opam", "exec", "--switch=5.3", "--"]
CMD ["dune", "build", "-p", "session_mesh", "@install"]
