#!/bin/sh
set -eu
export GIT_OPTIONAL_LOCKS=0
cd "$(dirname "$0")"
revision=$(cat SECP256K1_REVISION)
if [ ! -e secp/.git ]; then
    echo 'Initialize the pinned Git submodule from the repository root:' >&2
    echo '  git submodule update --init -- light-client/packages/bip352-wasm/secp' >&2
    exit 1
fi
if [ "$(git -C secp rev-parse HEAD)" != "$revision" ]; then
    echo "Expected libsecp256k1 revision $revision" >&2
    exit 1
fi
if [ -n "$(git -C secp status --porcelain --untracked-files=all)" ]; then
    echo 'Refusing to build from a modified secp checkout' >&2
    exit 1
fi
