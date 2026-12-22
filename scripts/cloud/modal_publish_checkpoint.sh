#!/usr/bin/env bash
set -euo pipefail

modal_bin="${MODAL_BIN:?MODAL_BIN missing}"
volume_name="${1:?volume missing}"
source_path="${2:?source missing}"
remote_path="${3:?destination missing}"
deploy_script="${4:?deploy script missing}"

"$modal_bin" volume put --force "$volume_name" "$source_path" "$remote_path"
exec "$modal_bin" deploy "$deploy_script"
