FROM node:22-alpine

WORKDIR /app
COPY package.json LICENSE NOTICE ./
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV HOST=0.0.0.0
ENV PORT=3080
ENV JEJAK_DATA_DIR=/app/data

EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3080/healthz || exit 1

CMD ["node", "src/server.mjs"]
