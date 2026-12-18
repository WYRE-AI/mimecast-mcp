FROM node:26-alpine AS builder
WORKDIR /app
COPY package*.json ./
# GitHub Packages auth comes in as a BuildKit secret (the release workflow
# passes --secret id=npmrc) so the token never lands in a layer or in image
# metadata. Local builds: --secret id=npmrc,src=$HOME/.npmrc
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci --ignore-scripts
COPY . .
RUN npm run build
RUN npm prune --omit=dev && npm cache clean --force

FROM node:26-alpine AS production

# Pull patched busybox (1.38.0-r13+) for CVE-2026-124747, CVE-2026-38753,
# CVE-2026-38755 and CVE-2025-60876; the node:26-alpine base still ships 1.38.0-r9
RUN apk upgrade --no-cache busybox busybox-binsh
RUN addgroup -g 1001 -S appuser && adduser -S appuser -u 1001 -G appuser
WORKDIR /app
COPY package*.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
USER appuser
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1
# Bind every interface inside the container. Host publish is loopback in
# docker-compose. Startup still refuses to run without CONDUIT_S2S_SECRET.
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_PORT=8080 \
    MCP_HTTP_HOST=0.0.0.0 \
    AUTH_MODE=gateway \
    LOG_LEVEL=info
CMD ["node", "dist/index.js"]

LABEL org.opencontainers.image.title="mimecast-mcp"
LABEL org.opencontainers.image.source="https://github.com/WYRE-AI/mimecast-mcp"
LABEL org.opencontainers.image.vendor="Wyre Technology"
LABEL io.modelcontextprotocol.server.name="io.github.WYRE-AI/mimecast-mcp"
