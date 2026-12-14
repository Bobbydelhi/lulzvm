FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/app/backend

RUN apt-get update && apt-get install -y --no-install-recommends \
    qemu-system-x86 qemu-utils ovmf iproute2 \
    lxc gnupg xz-utils \
    curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY backend/ backend/
COPY static/ static/

RUN mkdir -p /etc/lulzvm /var/lib/lulzvm /run/lulzvm /var/lib/lxc /var/cache/lxc

WORKDIR /app/backend
EXPOSE 8006

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:8006/api/health"]

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8006"]
