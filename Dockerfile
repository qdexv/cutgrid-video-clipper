FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python3-venv \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Isolated Python environment with headless OpenCV, NumPy, and yt-dlp + EJS solver
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir \
       opencv-python-headless \
       numpy \
       yt-dlp \
       yt-dlp-ejs

ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHON_PATH="/opt/venv/bin/python" \
    YTDLP_PATH="/opt/venv/bin/yt-dlp" \
    FFMPEG_PATH="ffmpeg" \
    FFPROBE_PATH="ffprobe" \
    NODE_ENV="production" \
    HOST="0.0.0.0" \
    PORT="10000"

WORKDIR /app

# Install server and client dependencies
COPY package.json ./
COPY server/package*.json ./server/
COPY client/package*.json ./client/
RUN npm --prefix server install --omit=dev && npm --prefix client install

# Copy application source and build Vite frontend
COPY . .
RUN npm run build \
    && mkdir -p /app/storage/uploads /app/storage/temp /app/storage/exports /app/storage/models /app/server/data

EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 10000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/src/index.js"]
