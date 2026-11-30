# signal-cli container for Cloudflare Containers.
# Default is the GraalVM native build: a JVM cold start on a 1/4 vCPU instance
# dominates both latency and the per-wake bill. Set SIGNAL_CLI_DIST=jvm to use
# the Java distribution instead (requires a larger instance; see COSTS.md).
FROM debian:trixie-slim

ARG SIGNAL_CLI_VERSION=0.14.10
ARG SIGNAL_CLI_DIST=native

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl python3 tar zlib1g \
  && rm -rf /var/lib/apt/lists/*

RUN set -eux; \
  if [ "$SIGNAL_CLI_DIST" = "jvm" ]; then \
    apt-get update \
      && apt-get install -y --no-install-recommends openjdk-25-jre-headless \
      && rm -rf /var/lib/apt/lists/*; \
    curl -fsSL -o /tmp/signal-cli.tar.gz \
      "https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}/signal-cli-${SIGNAL_CLI_VERSION}.tar.gz"; \
    mkdir -p /opt/signal-cli; \
    tar -xzf /tmp/signal-cli.tar.gz -C /opt/signal-cli --strip-components=1; \
    ln -sf /opt/signal-cli/bin/signal-cli /usr/local/bin/signal-cli; \
  else \
    curl -fsSL -o /tmp/signal-cli.tar.gz \
      "https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}/signal-cli-${SIGNAL_CLI_VERSION}-Linux-native.tar.gz"; \
    mkdir -p /tmp/signal-extract; \
    tar -xzf /tmp/signal-cli.tar.gz -C /tmp/signal-extract; \
    bin="$(find /tmp/signal-extract -type f -name signal-cli | head -n 1)"; \
    test -n "$bin"; \
    install -m 0755 "$bin" /usr/local/bin/signal-cli; \
    rm -rf /tmp/signal-extract /tmp/signal-cli.tar.gz; \
  fi; \
  signal-cli --version

COPY entrypoint.py /usr/local/lib/signal-mcp/entrypoint.py

RUN useradd --system --create-home --home-dir /var/lib/signal-cli --shell /usr/sbin/nologin signal \
  && mkdir -p /var/lib/signal-cli \
  && chown -R signal:signal /var/lib/signal-cli

USER signal
ENV SIGNAL_DATA_DIR=/var/lib/signal-cli
EXPOSE 8080
ENTRYPOINT ["python3", "-u", "/usr/local/lib/signal-mcp/entrypoint.py"]
