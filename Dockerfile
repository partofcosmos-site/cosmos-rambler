FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/ ./server/
COPY web/ ./web/
COPY design-system/ ./design-system/

ENV RAMBLER_HOST=0.0.0.0
ENV RAMBLER_PORT=7860
ENV PUBLIC_MODE=1
ENV MAX_CONCURRENT_SESSIONS=24

EXPOSE 7860
CMD ["node", "server/relay_server.mjs"]
