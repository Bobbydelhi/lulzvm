# syntax=docker/dockerfile:1

FROM python:3.12-slim-bookworm AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN python -m venv /opt/venv
COPY requirements.txt .
RUN /opt/venv/bin/pip install -r requirements.txt


FROM python:3.12-slim-bookworm

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="lulzVM" \
      org.opencontainers.image.description="Web console for QEMU/KVM virtual machines and LXC containers" \
      org.opencontainers.image.source="https://github.com/Bobbydelhi/lulzvm" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

RUN apt-get update && apt-get install -y --no-install-recommends \
        qemu-system-x86 qemu-utils ovmf iproute2 lxc gnupg xz-utils ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/lulzvm /var/lib/lulzvm /run/lulzvm /var/lib/lxc /var/cache/lxc

COPY --from=build /opt/venv /opt/venv
COPY backend/ /app/backend/
COPY static/ /app/static/

# The service runs as root: creating tap devices and bridges (CAP_NET_ADMIN), opening /dev/kvm and starting LXC
# are not possible for an unprivileged user without file capabilities on every helper binary.
# docker-compose.yml drops every other capability and mounts the root filesystem read-only.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    LULZVM_HOST=0.0.0.0 \
    LULZVM_PORT=8006

WORKDIR /app/backend
EXPOSE 8006
VOLUME ["/etc/lulzvm", "/var/lib/lulzvm"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['LULZVM_PORT'] + '/api/health', timeout=3)"]

CMD ["python", "-m", "lulzvm"]
