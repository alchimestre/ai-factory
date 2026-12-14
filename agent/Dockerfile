FROM node:26-alpine
RUN apk add --no-cache git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent/*.ts agent/
COPY launcher/*.ts launcher/
COPY bench/coder.ts bench/orchestrator.ts bench/planner.ts bench/usage.ts bench/
COPY bench/cases bench/cases
USER node
CMD ["node", "agent/agent.ts"]
