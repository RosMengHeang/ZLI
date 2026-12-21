# The relay alone, for a panel that brings its own HTTPS proxy (see ../README.md, "Run it on ServerOS").
FROM node:24-alpine
WORKDIR /app
COPY relay.mjs ./
# The proxy in front sets the client's address, which the per-address limits need.
ENV RELAY_HOST=0.0.0.0 RELAY_PORT=8787 RELAY_TRUST_PROXY=1
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "relay.mjs"]
