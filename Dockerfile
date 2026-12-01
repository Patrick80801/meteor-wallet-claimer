# Official Playwright image matching playwright ^1.51.1
FROM mcr.microsoft.com/playwright:v1.51.1-noble

WORKDIR /app

# Copy package manifests first for layer caching
COPY package*.json ./

RUN npm ci --omit=dev || npm install --omit=dev
RUN npx playwright install chromium

# Copy application source
COPY . .

ENV NODE_ENV=production

CMD ["node", "index.js"]
