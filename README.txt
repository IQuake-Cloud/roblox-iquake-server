Roblox iQuake - Docker deployment bundle

WHAT THIS DOES
- Runs the existing Express/P2PQuake server and the KyoshinMonitorLib .NET 8 worker in one Render Docker service.
- Node.js reads the worker at http://127.0.0.1:3100/api/realtime-intensity.
- The worker is bound to 127.0.0.1 only; port 3100 is not exposed publicly.
- After successful Render deployment, your own PC does not need to keep dotnet run or a terminal open.

IMPORTANT: REQUIRED FILES
Before pushing this folder to GitHub, put these two existing project files at this folder's root:
1) stations.csv
2) ShindoObsPoints.mpk.lz4

The MPK file was not included in this generated bundle because it was not available in the current upload session. Do not use an empty placeholder; copy your original file into the root folder.
Keep the MPK filename exactly: ShindoObsPoints.mpk.lz4

DEPLOYMENT
1) Keep your current Render Node service as-is for rollback.
2) Upload the contents of this folder to a new GitHub repository (or a separate branch/folder configured as the Docker build context).
3) Ensure Dockerfile, stations.csv, ShindoObsPoints.mpk.lz4, package.json, server.js, start.sh, and worker/ are all in the Docker build context root.
4) In Render, create a NEW Web Service from that repository.
5) Select Docker as the runtime/environment. Do not change or delete the old Node service.
6) Set the health check path to / if Render asks.
7) Deploy. Only switch Roblox's relay URL after checking the new service.

CHECKS
- Render root URL should show JSON with ok:true.
- /api/realtime-intensity should eventually show a positive count and station records.
- Root JSON's realtimeIntensity.available should become true after Node accepts the worker feed.

IMPORTANT LIMITS
- This source bundle has not been compiled or run in this environment because the .NET SDK/runtime build environment is unavailable here.
- The exact KyoshinMonitorLib API calls and Docker build must be validated by the first Render build. If the build log shows an error, share the complete error text and the relevant file can be corrected.
- A worker count of zero or a lastError means data acquisition is not yet successful; do not treat deployment alone as proof of live data.
- This is image-based extraction from the monitor image, not an official numeric station-data API. Keep testing private and review the provider's terms before any public redistribution.
- Do not expose worker port 3100 publicly.
