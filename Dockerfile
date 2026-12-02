# Native signal-cli. The JRE tarball is the fallback documented in the README.
FROM python:3.12-slim-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl tar libstdc++6 zlib1g \
  && rm -rf /var/lib/apt/lists/*

ARG SIGNAL_CLI_VERSION=0.14.10
ARG SIGNAL_CLI_SHA256=db9297789c5bbc6131df505d2f37abe43efa0b54200585f5e56b478e1cd93916

RUN curl -fsSL -o /tmp/signal-cli.tar.gz \
    "https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}/signal-cli-${SIGNAL_CLI_VERSION}-Linux-native.tar.gz" \
  && echo "${SIGNAL_CLI_SHA256}  /tmp/signal-cli.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/signal-cli.tar.gz -C /opt \
  && bin="$(find /opt -type f -name signal-cli | head -n 1)" \
  && test -n "$bin" \
  && test -x "$bin" \
  && ln -sf "$bin" /usr/local/bin/signal-cli \
  && rm /tmp/signal-cli.tar.gz

COPY container/supervisor.py /opt/supervisor.py

ENV SIGNAL_DATA_DIR=/var/lib/signal-cli
ENV SIGNAL_CLI_BIN=/usr/local/bin/signal-cli
ENV PYTHONUNBUFFERED=1

EXPOSE 8080
ENTRYPOINT ["python", "-u", "/opt/supervisor.py"]
