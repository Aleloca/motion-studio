#!/usr/bin/env bash
# MinIO for the S3 contract test (packages/core/test/platform-s3-contract.test.ts): `scripts/minio-test.sh up|down`.
# Port 9100, bucket `ms-test`, fixed TEST-ONLY credentials (the contract test uses the same ones):
#   MS_TEST_S3_ENDPOINT=http://127.0.0.1:9100  access key ms-test-access  secret key ms-test-secret-key  region us-east-1
set -euo pipefail
NAME=ms-minio-test
PORT=9100
ACCESS=ms-test-access
SECRET=ms-test-secret-key
BUCKET=ms-test
# MinIO no longer publishes pullable images, so the default is RustFS (S3-compatible). Any S3 server works, e.g. MinIO from a
# private registry:  MS_MINIO_IMAGE=my/minio MS_MINIO_ARGS="server /data" scripts/minio-test.sh up
IMAGE="${MS_MINIO_IMAGE:-rustfs/rustfs:latest}"
ARGS="${MS_MINIO_ARGS:-/data}"

case "${1:-}" in
  up)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker run -d --name "$NAME" -p "$PORT:9000" \
      -e "MINIO_ROOT_USER=$ACCESS" -e "MINIO_ROOT_PASSWORD=$SECRET" \
      -e "RUSTFS_ACCESS_KEY=$ACCESS" -e "RUSTFS_SECRET_KEY=$SECRET" \
      "$IMAGE" $ARGS >/dev/null
    for _ in $(seq 1 60); do
      curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
      sleep 1
    done
    curl -s -o /dev/null "http://127.0.0.1:$PORT/" || { echo "the S3 server did not become ready" >&2; exit 1; }
    # The minio image has no mc: create the bucket with a signed PUT (Node, same signer as the product).
    cd "$(dirname "$0")/../packages/core"
    MS_URL="http://127.0.0.1:$PORT/$BUCKET" MS_AK="$ACCESS" MS_SK="$SECRET" node --input-type=module -e '
      import { AwsClient } from "aws4fetch";
      const c = new AwsClient({ accessKeyId: process.env.MS_AK, secretAccessKey: process.env.MS_SK, service: "s3", region: "us-east-1" });
      const r = await c.fetch(process.env.MS_URL, { method: "PUT" });
      if (!r.ok && r.status !== 409) { console.error("create bucket failed: HTTP " + r.status); process.exit(1); }
    '
    echo "MinIO up: MS_TEST_S3_ENDPOINT=http://127.0.0.1:$PORT (bucket $BUCKET)"
    ;;
  down)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    echo "MinIO down"
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
