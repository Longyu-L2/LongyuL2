# LONGYU L1 cache: a read-ahead proxy between a LONGYU node's op-node and public BSC endpoints, so a
# node that is behind catches up several times faster. It has no dependencies: Node runs the
# TypeScript source as it is. Private network only: it gets no public address.
# Build from the repository root: docker build -f chain/railway/l1-cache/Dockerfile -t longyu-l1-cache .
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY chain/railway/l1-cache/src src
RUN useradd --system --uid 10001 longyu
USER longyu
EXPOSE 8545
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8545)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--max-old-space-size=2048", "src/server.ts"]
