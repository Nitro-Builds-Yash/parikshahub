# One image for every service, worker, simulator and test runner.
# The compose `command` picks the entrypoint.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build:web
ENV NODE_ENV=production
CMD ["npx", "tsx", "src/simulators/app.ts"]
