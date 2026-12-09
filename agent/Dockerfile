FROM node:24-alpine
RUN apk add --no-cache git libstdc++ libgcc
COPY --from=oven/bun:1.3-alpine /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent/*.ts agent/
COPY launcher/*.ts launcher/
COPY bench/*.ts bench/
COPY bench/cases bench/cases
USER node
CMD ["node", "agent/agent.ts"]
