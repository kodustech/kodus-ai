#!/usr/bin/env bash
# Offline: synthetic repo, mocked GitHub responses, no AWS or agent37 access.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
script=$root/scripts/gitops/runtime-cell-release.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
git init -q
git config user.name test
git config user.email test@example.invalid
mkdir -p apps/runtime-cell
echo original > apps/runtime-cell/main.go
git add .
git commit -qm base
base=$(git rev-parse HEAD)
echo docs > README.md
git add .
git commit -qm docs
[[ $("$script" plan 2.2.25 "") == build=true ]]
[[ $("$script" plan 2.2.25 "$base") == build=false ]]
echo changed > apps/runtime-cell/main.go
git commit -qam cell
[[ $("$script" plan 2.2.26 "$base") == build=true ]]
for tag in web-2.2.26 mcp-manager-2.2.26 2.2.26-rc.1; do
  [[ $("$script" plan "$tag" "$base") == build=false ]]
done
cat > gh <<'MOCK'
#!/usr/bin/env bash
if [[ $2 == --method ]]; then shift 2; fi
case "$2" in
  repos/test/infra/pulls/42) echo "$STATE" ;;
  repos/test/infra/contents/envs/aws/prod/runtime-control-plane.tfvars) echo "cell_base_image = \"$PIN\"" ;;
  *) exit 2 ;;
esac
MOCK
chmod +x gh
export PATH="$tmp:$PATH"
expected="registry/cell@sha256:$(printf 'a%.0s' {1..64})"
export STATE=merged PIN="$expected"
check_pin() { "$script" wait test/infra "$1" main "$expected"; }
check_pin 42
check_pin ""
if STATE=closed check_pin 42 >/dev/null; then exit 1; fi
if PIN=other check_pin 42 >/dev/null; then exit 1; fi
if PIN=other check_pin "" >/dev/null; then exit 1; fi

# Stop at the missing credential check. Never start a VM.
sed "s|/opt/cell-base/pkg/pkg.env|$tmp/pkg.env|g" "$root/docker/runtime-cell-base/entrypoint.sh" > entry.sh
printf 'VERSION=a37-0123456789ab\nINSTALLER_SHA=abcdef012\n' > pkg.env
entry() { env -i PATH="$PATH" bash entry.sh "$@" 2>&1 || true; }
name=kodus-cell-0123456789ab-iabcdef012
[[ $(entry "$name" --verify-package) == *"is not set"* ]]
[[ $(entry kodus-cell-manual) == *"is not set"* ]]
[[ $(entry "${name%?}3" --verify-package) == *"does not match"* ]]
[[ $(entry kodus-cell-0123456789ac-iabcdef012 --verify-package) == *"does not match"* ]]
echo "Runtime cell release checks passed"
