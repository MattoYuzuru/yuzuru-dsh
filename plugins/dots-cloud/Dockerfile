ARG NODE_IMAGE=node:24-slim
FROM ${NODE_IMAGE}

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=384" \
    TMPDIR="/tmp" \
    XDG_CACHE_HOME="/tmp"

# Verify built-in Node 24+ `node:sqlite` (`DatabaseSync` + FTS5) works without flags,
# and create dedicated unprivileged service user UID/GID 10001
RUN node -e "import('node:sqlite').then(({DatabaseSync})=>{const db=new DatabaseSync(':memory:');db.exec('CREATE VIRTUAL TABLE t USING fts5(x);');db.close();})" \
 && groupadd --gid 10001 dshdots \
 && useradd --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin dshdots \
 && mkdir -p /app /data/db /data/forensic /config /run/secrets \
 && chown -R 10001:10001 /app /data

WORKDIR /app

COPY --chown=10001:10001 package.json ./
COPY --chown=10001:10001 src ./src
COPY --chown=10001:10001 config ./config
COPY --chown=10001:10001 deploy/entrypoint.sh /usr/local/bin/dsh-dots-entrypoint.sh
RUN chmod 0755 /usr/local/bin/dsh-dots-entrypoint.sh

USER 10001:10001

EXPOSE 3840

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://'+(process.env.DSH_DOTS_BIND||'127.0.0.1:3840')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/dsh-dots-entrypoint.sh"]
CMD ["node", "src/index.js"]
