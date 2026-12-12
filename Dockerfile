FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONPATH=/app/backend

RUN apt-get update && apt-get install -y --no-install-recommends \
    qemu-system-x86 \
    qemu-utils \
    lxc \
    bridge-utils \
    iproute2 \
    ovmf \
    procps \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY backend/ /app/backend/
COPY static/ /app/static/

RUN mkdir -p \
    /etc/lulzvm/vms \
    /etc/lulzvm/containers \
    /run/lulzvm \
    /var/log/lulzvm/vms \
    /var/lib/lulzvm/images \
    /var/lib/lxc

WORKDIR /app/backend

EXPOSE 8006

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:8006/api/health"]

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8006"]
