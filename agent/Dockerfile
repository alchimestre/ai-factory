FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent/agent.ts agent/
USER node
CMD ["node", "agent/agent.ts"]
