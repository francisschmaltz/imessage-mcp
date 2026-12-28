FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS dependencies
WORKDIR /app

# The locked dependencies are JavaScript and shared by both target platforms.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM dependencies AS test
RUN apt-get update -qq && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY src ./src
COPY test ./test
CMD ["npm", "test"]

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY src ./src

USER node
EXPOSE 3000
CMD ["node", "src/index.js"]
