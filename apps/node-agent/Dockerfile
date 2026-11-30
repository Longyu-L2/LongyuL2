# LONGYU node agent: the node's identity and its proofs, next to the server's own op-geth and op-node
# (chain/node/docker-compose.yml). Build from the repository root:
#   docker build -f apps/node-agent/Dockerfile -t longyu-node-agent .
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/abis/package.json packages/abis/
COPY packages/reward-engine/package.json packages/reward-engine/
COPY packages/node-proof/package.json packages/node-proof/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/explorer/package.json apps/explorer/
COPY apps/signer/package.json apps/signer/
COPY apps/watchtower/package.json apps/watchtower/
COPY apps/tgbot/package.json apps/tgbot/
COPY apps/node-agent/package.json apps/node-agent/
RUN npm ci --include=dev --workspace @longyu/node-agent --include-workspace-root=false

COPY packages/node-proof/src packages/node-proof/src
COPY apps/node-agent/src apps/node-agent/src

RUN useradd --system --uid 10001 longyu && mkdir -p /data
WORKDIR /app/apps/node-agent
# The status page listens inside the container; docker-compose.yml publishes it on 127.0.0.1 only.
ENV DATA_DIR=/data STATUS_HOST=0.0.0.0 STATUS_PORT=9090
EXPOSE 9090
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD node -e "fetch('http://127.0.0.1:9090/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The volume at /data (the node key) mounts owned by root: it is handed to the agent's own user,
# closed to everyone else, and the agent then runs with no other rights (setpriv is in the base image).
CMD ["/bin/sh", "-c", "chown -R longyu /data && chmod 0700 /data && exec setpriv --reuid=10001 --regid=$(id -g longyu) --init-groups node --import tsx src/main.ts"]
