# Build context is the repository root:
#   docker build -f examples/express-stripe/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY examples/express-stripe/package.json examples/express-stripe/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm run build -w examples/express-stripe

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/examples/express-stripe/package.json examples/express-stripe/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist dist
COPY --from=build /app/examples/express-stripe/dist examples/express-stripe/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "examples/express-stripe/dist/server.js"]
