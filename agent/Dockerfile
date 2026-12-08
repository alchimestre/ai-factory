FROM node:24-alpine
RUN apk add --no-cache git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent/advisor.ts agent/agent.ts agent/coder.ts agent/dashboard.ts agent/integrator.ts agent/judge.ts agent/model.ts agent/orchestrator.ts agent/operator.ts agent/reviewer.ts agent/service.ts agent/
COPY launcher/launcher.ts launcher/sandbox.ts launcher/
COPY bench/coder.ts bench/orchestrator.ts bench/planner.ts bench/usage.ts bench/
COPY bench/cases bench/cases
USER node
CMD ["node", "agent/agent.ts"]
