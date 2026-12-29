FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-inter && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY migrations migrations
COPY public public
COPY src src
RUN mkdir -p /data/media && chown -R node /data
USER node
ENV MEDIA_DIR=/data/media
EXPOSE 3000
CMD ["node", "src/main.ts", "all"]
