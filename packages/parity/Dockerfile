# @decocms/parity as a container — for the control-plane's k8s cron job (`parity sweep schedule`)
# and for anyone who wants `parity` without a local Node/Playwright setup.
#
# Base: Microsoft's Playwright image already ships Chromium + every system lib it needs, which is
# most of what a parity run is. Pin the Playwright version to the one `packages/parity` depends on
# (`playwright ^1.49`): a newer browser than the library expects fails at launch, not at build.
#
#   docker build -t ghcr.io/decocms/parity:local packages/parity
#   docker run --rm -e PARITY_LOGIN_EMAIL -e PARITY_LOGIN_PASSWORD -e PARITY_STUDIO_URL -e PARITY_STUDIO_TOKEN \
#     -v "$PWD/.parityrc.json:/work/.parityrc.json:ro" -v "$PWD/parity-output:/work/parity-output" \
#     ghcr.io/decocms/parity:local sweep --url https://store.example --board studio --yes
#
# Build arg PARITY_VERSION pins the npm version (default: latest). CI passes the version it just
# published, so the image and the npm package are the same code.
FROM mcr.microsoft.com/playwright:v1.49.1-jammy

ARG PARITY_VERSION=latest
ENV CI=1 \
    NODE_ENV=production \
    # The image's browsers live here; without it Playwright looks in ~/.cache and finds nothing.
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN npm install -g "@decocms/parity@${PARITY_VERSION}" \
    && npm cache clean --force

# Everything parity reads/writes is relative to the working dir: `.parityrc.json`, `.parityignore`,
# `learned-selectors.json`, `parity-output/`. Mount or bake them here.
WORKDIR /work

# The job passes the subcommand and flags as container args: `["sweep", "--url", …]`.
ENTRYPOINT ["parity"]
CMD ["--help"]
