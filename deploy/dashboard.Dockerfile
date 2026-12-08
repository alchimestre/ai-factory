FROM node:24-alpine
WORKDIR /app
COPY . .
RUN npm install --no-audit --no-fund && npm run build && npm prune --omit=dev
USER node
CMD ["node", "server.js"]
