FROM oven/bun:1.5.0-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile --ignore-scripts

FROM node:24-alpine
WORKDIR /app
COPY --from=deps /app ./
COPY controller.mjs .
USER node
CMD ["node", "controller.mjs"]
