# Build the .NET 8 worker
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS worker-build
WORKDIR /src
COPY worker/ ./
COPY ShindoObsPoints.mpk.lz4 ./ShindoObsPoints.mpk.lz4
RUN dotnet restore
RUN dotnet publish -c Release -o /out

# Runtime: .NET 8 + Node.js 22
FROM mcr.microsoft.com/dotnet/aspnet:8.0
ENV NODE_ENV=production
ENV DOTNET_NOLOGO=1
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY stations.csv ./
COPY --from=worker-build /out ./worker
COPY start.sh ./
RUN chmod +x /app/start.sh

# MPK is copied into the worker output and used by the .NET process.
COPY ShindoObsPoints.mpk.lz4 ./worker/ShindoObsPoints.mpk.lz4
ENV REALTIME_INTENSITY_FEED_URL=http://127.0.0.1:3100/api/realtime-intensity
CMD ["/app/start.sh"]
