FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS web
WORKDIR /build/web
COPY web/package.json web/bun.lock ./
RUN test "$(bun --version)" = 1.4.4 && bun install --frozen-lockfile --ignore-scripts
COPY web/ ./
COPY VERSION /build/VERSION
RUN DISABLE_ESLINT_PLUGIN=true VITE_REACT_APP_VERSION="$(cat /build/VERSION)" bun run build

FROM golang:1.27.3-alpine@sha256:fa3d596898d9f126af7c01d14ee7597bab3f39cccf392ef36b69fe77cd681f18 AS binary
ENV CGO_ENABLED=0 GOWORK=off GOTOOLCHAIN=local
WORKDIR /build
COPY go.mod go.sum ./
COPY relaykit/go.mod ./relaykit/go.mod
COPY tokenkit/go.mod ./tokenkit/go.mod
RUN test "$(go env GOVERSION)" = go1.27.3 && go mod download
COPY . .
COPY --from=web /build/web/dist ./web/dist
RUN go build -trimpath -buildvcs=false -pgo="$(go list -m -f '{{.Dir}}' github.com/MoeForge/moejs)/default.pgo" \
    -ldflags "-s -w -X github.com/QuantumNous/new-api/common.Version=$(cat VERSION)" -o /build/out/new-api .

FROM alpine:3.23.3@sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659
ENV HOST=127.0.0.1 PORT=8803
COPY --from=web /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=binary /build/out/new-api /usr/local/bin/new-api
COPY LICENSE NOTICE THIRD-PARTY-LICENSES.md /licenses/
RUN mkdir -p /data /logs && chown 10001:10001 /data /logs
WORKDIR /data
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/new-api", "--log-dir", "/logs"]
