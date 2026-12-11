# TradeNest FX sync server: Node, Wine and MetaTrader 5 in one image.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    WINEPREFIX=/opt/wine \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES="mscoree,mshtml=" \
    DISPLAY=:99

# Wine from WineHQ, plus a virtual screen for MetaTrader and Node for the server.
RUN dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg xvfb xauth procps \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://dl.winehq.org/wine-builds/winehq.key -o /etc/apt/keyrings/winehq-archive.key \
 && curl -fsSL https://dl.winehq.org/wine-builds/ubuntu/dists/noble/winehq-noble.sources -o /etc/apt/sources.list.d/winehq-noble.sources \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get update \
 && apt-get install -y --install-recommends winehq-stable \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

# Ubuntu images already have a user with ID 1000, which ours replaces.
RUN (userdel --remove ubuntu 2>/dev/null || true) \
 && useradd --create-home --uid 1000 app \
 && mkdir -p /opt/wine /srv/tradenest/accounts /app \
 # The virtual screen needs this folder, and only root can create it.
 && mkdir -p -m 1777 /tmp/.X11-unix \
 && chown -R app:app /opt/wine /srv/tradenest /app

USER app
WORKDIR /app

# MetaTrader 5 is installed once into the image. Each account later gets its own copy of it.
COPY --chown=app:app docker/install-mt5.sh /app/docker/install-mt5.sh
RUN bash /app/docker/install-mt5.sh

COPY --chown=app:app server.mjs /app/server.mjs
COPY --chown=app:app connector/TradeNestSync.ex5 /app/connector/TradeNestSync.ex5
COPY --chown=app:app docker/start.sh /app/docker/start.sh

ENV API_HOST=0.0.0.0 DATA_DIR=/srv/tradenest
VOLUME /srv/tradenest
EXPOSE 8080
CMD ["bash", "/app/docker/start.sh"]
