FROM node:26-bookworm
ARG GITLEAKS_VERSION=8.30.1
RUN apt-get update \
  && apt-get install -y --no-install-recommends librsvg2-bin procps \
  && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
  arch=$(dpkg --print-architecture); \
  if [ "$arch" = amd64 ]; then arch=x64; fi; \
  archive="gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz"; \
  base="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}"; \
  cd /tmp; \
  curl -fsSLO --retry 5 --retry-all-errors "$base/$archive"; \
  curl -fsSLO --retry 5 --retry-all-errors "$base/gitleaks_${GITLEAKS_VERSION}_checksums.txt"; \
  grep " $archive\$" "gitleaks_${GITLEAKS_VERSION}_checksums.txt" | sha256sum -c -; \
  tar -xzf "$archive" -C /usr/local/bin gitleaks; \
  rm -f /tmp/gitleaks_*
