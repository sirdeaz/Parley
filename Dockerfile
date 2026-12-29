FROM node:22-slim AS web
WORKDIR /w
COPY design ./design
COPY scripts ./scripts
COPY web ./web
WORKDIR /w/web
RUN npm ci && npm run build

FROM python:3.12-slim
WORKDIR /app
COPY server ./server
RUN pip install --no-cache-dir ./server
COPY --from=web /w/web/dist ./web/dist
ENV PARLEY_WEB_DIR=/app/web/dist PARLEY_DATA_DIR=/data PARLEY_DB=sqlite:////data/parley.db
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "parley.main:app", "--host", "0.0.0.0", "--port", "8000", "--timeout-graceful-shutdown", "5"]
