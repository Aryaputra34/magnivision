# syntax=docker/dockerfile:1
# Data-only OCI image carrying the generic MagniVision model weights (~227 MB).
# Build context is the repository root:
#   docker build -f deploy/models/Dockerfile -t magnivision-models:v1.0.0 .

FROM python:3.12-alpine AS fetch
WORKDIR /build
COPY services/engine/models/manifest.json ./manifest.json
COPY tools/fetch_models.py ./fetch_models.py
RUN --mount=type=secret,id=github_token,required=false \
    python3 fetch_models.py --manifest manifest.json --dest /models --token-file /run/secrets/github_token \
 && cp manifest.json /models/manifest.json

FROM alpine:3.21
COPY --from=fetch /models /models
COPY deploy/models/sync-models.sh /usr/local/bin/sync-models.sh
RUN chmod +x /usr/local/bin/sync-models.sh
ENTRYPOINT ["/usr/local/bin/sync-models.sh"]
