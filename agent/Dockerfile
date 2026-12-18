FROM node:26-alpine
ARG GITLEAKS_VERSION=8.30.1
RUN apk add --no-cache git git-daemon \
 && case "$(uname -m)" in aarch64) arch=arm64 ;; x86_64) arch=x64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac \
 && base="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}" \
 && archive="gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz" \
 && wget -q "$base/$archive" "$base/gitleaks_${GITLEAKS_VERSION}_checksums.txt" \
 && grep " $archive\$" "gitleaks_${GITLEAKS_VERSION}_checksums.txt" | sha256sum -c - \
 && tar -xzf "$archive" -C /usr/local/bin gitleaks \
 && rm "$archive" "gitleaks_${GITLEAKS_VERSION}_checksums.txt"
WORKDIR /app
COPY package.json package-lock.json ./
COPY patches patches
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent/*.ts agent/gitleaks.toml agent/
COPY launcher/*.ts launcher/
COPY viewer/kube.ts viewer/
COPY bench/coder.ts bench/orchestrator.ts bench/planner.ts bench/usage.ts bench/
COPY bench/cases bench/cases
COPY deploy/git-host.ts deploy/hooks.ts deploy/
USER node
CMD ["node", "agent/agent.ts"]
