# Digest-pinned bases (2026-12-01). Bump the tag and digest together.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS deps
RUN corepack enable
WORKDIR /app
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/packages/ui/package.json ./packages/ui/package.json
RUN pnpm install --frozen-lockfile

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS builder
RUN corepack enable
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY web/ ./
COPY db/migrations ./db/migrations
# Build-time placeholders only, scoped to this command. Runtime env overrides
# every value, and no production secret is baked into the image.
RUN AUTH_SECRET=build-only-not-a-secret \
    APP_ORIGIN=http://app.localhost:8080 \
    CONTENT_ORIGIN=http://content.localhost:8080 \
    AUTH_URL=http://app.localhost:8080 \
    AUTH_TRUST_HOST=true \
    AUTH_RESEND_KEY=build-only \
    EMAIL_FROM=build@example.test \
    DATABASE_URL=postgresql://app_runtime:app@127.0.0.1:5432/brief_portal \
    AUTH_DATABASE_URL=postgresql://auth_runtime:auth@127.0.0.1:5432/brief_portal \
    STORAGE_DRIVER=local \
    STORAGE_LOCAL_ROOT=/tmp/build-content \
    pnpm build

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    MIGRATIONS_DIR=/app/db/migrations \
    NEXT_TELEMETRY_DISABLED=1 \
    HOME=/tmp
# Code is copied root-owned and stays read-only. Only the storage volume and
# the Next.js cache tmpfs mount are writable at runtime.
RUN addgroup -S -g 10001 app \
    && adduser -S -u 10001 -G app -h /tmp -s /sbin/nologin app \
    && mkdir -p /data/content
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/scripts/migrate.ts ./scripts/migrate.ts
COPY --from=builder /app/db/migrations ./db/migrations
RUN mkdir -p /app/.next/cache && chown -R app:app /data /app/.next/cache
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
