FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json ./
COPY server.ts ./
COPY public ./public
COPY data ./data

ENV NODE_ENV=production
EXPOSE 3000

CMD ["bun", "run", "server.ts"]
