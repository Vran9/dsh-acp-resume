# Independent V3 Temporal execution worker image.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY temporal-worker/package.json temporal-worker/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY temporal-worker/tsconfig.json ./
COPY temporal-worker/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json
USER node
ENTRYPOINT ["node", "dist/worker.js"]
