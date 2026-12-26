FROM oven/bun:1.4.3 AS base
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY --parents packages/*/package.json packages/*/playground/package.json ./

FROM base AS builder
RUN bun install --frozen-lockfile
COPY . .
RUN bun run --filter @usex/raft build && bun run --filter @usex/raft-nestjs build && bun run --filter @usex/raft-nestjs-playground build

FROM base AS production-dependencies
RUN bun install --production --frozen-lockfile --ignore-scripts --filter '@usex/raft-nestjs-playground...'

FROM production-dependencies AS production
COPY --from=builder /app/packages/raft/dist ./packages/raft/dist
COPY --from=builder /app/packages/nest/dist ./packages/nest/dist
COPY --from=builder /app/packages/nest/playground/dist ./packages/nest/playground/dist
RUN mkdir -p /app/data && chown bun:bun /app/data
ENV NODE_ENV=production
ENV RAFT_DATA_DIR=/app/data
USER bun
EXPOSE 3000
CMD ["bun", "packages/nest/playground/dist/main.js"]
