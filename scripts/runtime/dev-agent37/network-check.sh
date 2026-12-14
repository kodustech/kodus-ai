#!/usr/bin/env bash
# Checks, on an agent37 Run host made with the pool's network allow list (agent37-dev.yaml.tmpl `network.allow`), that each
# class of destination a Run and a template build need is reachable and that destinations off the list are not. Read only:
# it downloads a few small public files to /dev/null and pulls one tiny public image (removed again if it was not there).
#
#   network-check.sh HUB_HOST [HUB_PORT]     (HUB_PORT defaults to 3410, the hub's cell port)
#
# With EVIDENCE_HOST set to the evidence bucket's host (RUNTIME_FLEET_HOST_ALLOW, bucket.s3.REGION.amazonaws.com), it also
# checks that opening that one bucket did not open S3: every bucket shares S3's addresses, so a fence that matches addresses
# lets a host reach any bucket, its own included. Only anonymous requests; a bucket that does not exist stands for "another".
#
# One line per check: NAME  ok|blocked  expect=ok|blocked  PASS|FAIL  [detail]. `info` lines measure what the list does not
# decide (whether agent37 filters DNS by name, enforces by SNI or by resolved IP, which host a redirect lands on) and never
# FAIL. Exit 0 when every check matched its expectation, 1 otherwise. It never prints a token, a key or a signed URL: the
# Docker Hub pull token stays in a mode-600 header file it deletes, and a redirect is shown by its host only.
#
# Run it through the agent37 exec API (the sandbox plane, as build-cell-base.sh vm_exec does), from a machine with the
# agent37 key in a mode-600 file. Set INSTANCE_ID to the host's agent37 instance id (runtime.runtime_hosts.provider_id in
# the kodus_runtime database, pool_id agent37-dev, state ready) and HUB_HOST to the hub host the pool was rendered with:
#
#   KEY_FILE=~/.agent37/key
#   B64=$(base64 < scripts/runtime/dev-agent37/network-check.sh | tr -d '\n')
#   python3 -I -c 'import json,sys; print(json.dumps({"command": "printf %s " + sys.argv[1] + " | base64 -d > /root/network-check.sh && bash /root/network-check.sh " + sys.argv[2], "timeout": 590}))' "$B64" "$HUB_HOST" |
#     curl -sS --fail-with-body -m 660 -H @<(printf 'X-Agent37-Key: %s\n' "$(cat "$KEY_FILE")") -H 'Content-Type: application/json' \
#       -X POST "https://sandbox.agent37.app/v1/instances/$INSTANCE_ID/exec" --data-binary @- |
#     python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(d.get("stdout","")); print(d.get("stderr",""), file=sys.stderr); sys.exit(d.get("exit_code") or 0)'
#
# The key goes through a file descriptor, never the command line. The host must be one the fleet made (or a VM created
# from the cell base with the same `network.allow`): a VM without the list passes the reachable checks and FAILs the
# blocked ones. A host whose Run is in flight is fine: nothing here touches the cell, its Docker networks or its images.
set -uo pipefail

HUB=${1:?usage: network-check.sh HUB_HOST [HUB_PORT]}
HUB_PORT=${2:-3410}
[[ $HUB =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || { echo "network-check: HUB_HOST must be a name or an IPv4 address, no scheme or port" >&2; exit 2; }
[[ $HUB_PORT =~ ^[0-9]{1,5}$ ]] || { echo "network-check: HUB_PORT must be a number" >&2; exit 2; }
T=${CHECK_TIMEOUT:-15}
[[ $T =~ ^[0-9]{1,3}$ ]] || T=15
UA=kodus-network-check
FAILS=0
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

# report NAME STATUS EXPECT [DETAIL]
report() {
  local verdict=PASS
  if [ "$3" != info ] && [ "$2" != "$3" ]; then verdict=FAIL; FAILS=$((FAILS + 1)); fi
  [ "$3" = info ] && verdict=info
  printf '%-26s %-8s expect=%-8s %-5s %s\n' "$1" "$2" "$3" "$verdict" "${4:-}"
}

# code URL [curl args...]: the final HTTP status, 000 when no HTTP answer came (DNS refused, connection or TLS cut, timeout).
code() {
  local url=$1
  shift
  curl -sS -o /dev/null -A "$UA" --max-time "$T" -w '%{http_code}' "$@" "$url" 2>/dev/null || true
}

# host_of URL: the host of a URL, nothing of its path or query (a signed URL's signature stays unprinted).
host_of() { printf '%s' "$1" | sed -E 's#^[a-zA-Z]+://##; s#[/?].*$##; s#^.*@##; s#:[0-9]+$##'; }

# reach NAME EXPECT URL [curl args...]: ok when any HTTP answer came back.
reach() {
  local name=$1 expect=$2 url=$3 c
  shift 3
  c=$(code "$url" "$@")
  if [ "${c:-000}" = 000 ]; then report "$name" blocked "$expect" "$(host_of "$url")"; else report "$name" ok "$expect" "$(host_of "$url") http=$c"; fi
}

# fetch NAME URL [curl args...]: ok only on a 200 after redirects, with the host the last redirect landed on.
fetch() {
  local name=$1 url=$2 out c last
  shift 2
  out=$(curl -sS -L --max-redirs 5 -o /dev/null -A "$UA" --max-time "$T" -w '%{http_code} %{url_effective}' "$@" "$url" 2>/dev/null || true)
  c=${out%% *}
  last=$(host_of "${out#* }")
  if [ "${c:-000}" = 200 ]; then report "$name" ok ok "landed=$last"
  elif [ "${c:-000}" = 000 ]; then report "$name" blocked ok "from=$(host_of "$url")"
  else report "$name" ok ok "landed=$last http=$c (reachable, not a 200)"; fi
}

# dns_a NAME SERVER: the first IPv4 address SERVER answers for NAME over UDP 53, empty when none.
dns_a() {
  command -v python3 >/dev/null || return 0
  python3 -I - "$1" "$2" <<'PY' 2>/dev/null || true
import random, socket, struct, sys
name, server = sys.argv[1], sys.argv[2]
q = struct.pack(">HHHHHH", random.randint(0, 65535), 0x0100, 1, 0, 0, 0)
q += b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\0" + struct.pack(">HH", 1, 1)
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(5)
s.sendto(q, (server, 53))
r = s.recv(4096)
if r[3] & 15:
    sys.exit(0)
def skip(i):
    while r[i]:
        if r[i] & 0xC0 == 0xC0:
            return i + 2
        i += r[i] + 1
    return i + 1
i = skip(12) + 4
for _ in range(struct.unpack(">H", r[6:8])[0]):
    i = skip(i)
    typ, _, _, ln = struct.unpack(">HHIH", r[i:i + 10])
    i += 10
    if typ == 1 and ln == 4:
        print(".".join(str(b) for b in r[i:i + 4]))
        break
    i += ln
PY
}

echo "# network-check on $(hostname 2>/dev/null || echo host), $(date -u +%Y-%m-%dT%H:%M:%SZ)"

# 1. The hub: the cell's wss connection and enrollment (compose.fleet.yml.tmpl RUNTIME_FLEET_HUB_PUBLIC_URL).
if timeout "$T" bash -c "exec 3<>/dev/tcp/$HUB/$HUB_PORT" 2>/dev/null; then report hub-tcp ok ok "$HUB:$HUB_PORT"
else report hub-tcp blocked ok "$HUB:$HUB_PORT"; fi

# 2. DNS: the host's resolver, and the egress resolver's upstream (1.1.1.1:53, kodus-installer cell-host.sh UPSTREAM_DNS).
if getent hosts registry-1.docker.io >/dev/null 2>&1; then report dns-host-resolver ok ok registry-1.docker.io
else report dns-host-resolver blocked ok registry-1.docker.io; fi
if [ -n "$(dns_a registry-1.docker.io 1.1.1.1)" ]; then report dns-egress-upstream ok ok "registry-1.docker.io via 1.1.1.1:53"
else report dns-egress-upstream blocked ok "registry-1.docker.io via 1.1.1.1:53"; fi

# 3. Docker Hub, as the mirror pulls (cmd/egress/main.go:72-73, internal/mirror/oci.go): token, manifest, blob.
REPO=library/busybox
HDR="$WORK/auth.hdr"
TOKEN_JSON=$(curl -sS -A "$UA" --max-time "$T" "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$REPO:pull" 2>/dev/null || true)
if [ -n "$TOKEN_JSON" ] && command -v python3 >/dev/null; then
  (umask 077 && printf '%s' "$TOKEN_JSON" | python3 -I -c 'import json,sys; print("Authorization: Bearer " + json.load(sys.stdin)["token"])' >"$HDR" 2>/dev/null) || : >"$HDR"
fi
unset TOKEN_JSON
if [ -s "$HDR" ]; then report dockerhub-token ok ok auth.docker.io; else report dockerhub-token blocked ok auth.docker.io; fi
ACCEPT='Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
LAYER=''
if [ -s "$HDR" ]; then
  INDEX=$(curl -sS -A "$UA" --max-time "$T" -H @"$HDR" -H "$ACCEPT" "https://registry-1.docker.io/v2/$REPO/manifests/1.36" 2>/dev/null || true)
  MDIGEST=$(printf '%s' "$INDEX" | python3 -I -c 'import json,sys
d = json.load(sys.stdin)
m = [x for x in d.get("manifests", []) if x.get("platform", {}).get("os") == "linux" and x.get("platform", {}).get("architecture") == "amd64"]
print(m[0]["digest"] if m else "")' 2>/dev/null || true)
  if [ -n "$MDIGEST" ]; then
    LAYER=$(curl -sS -A "$UA" --max-time "$T" -H @"$HDR" -H "$ACCEPT" "https://registry-1.docker.io/v2/$REPO/manifests/$MDIGEST" 2>/dev/null |
      python3 -I -c 'import json,sys; l = json.load(sys.stdin).get("layers", []); print(l[0]["digest"] if l else "")' 2>/dev/null || true)
  fi
  if [ -n "$LAYER" ]; then report dockerhub-manifest ok ok "registry-1.docker.io $REPO:1.36 linux/amd64"
  else report dockerhub-manifest blocked ok "registry-1.docker.io $REPO:1.36"; fi
else
  report dockerhub-manifest blocked ok "registry-1.docker.io (no token)"
fi
if [ -n "$LAYER" ]; then
  # Where the registry sends the blob (the host to keep on the list), then the blob itself, following that redirect.
  REDIRECT=$(curl -sS -o /dev/null -A "$UA" --max-time "$T" -H @"$HDR" -w '%{redirect_url}' "https://registry-1.docker.io/v2/$REPO/blobs/$LAYER" 2>/dev/null || true)
  report dockerhub-blob-redirect ok info "lands on $(host_of "${REDIRECT:-none}")"
  unset REDIRECT
  # The token stays with the registry: since 7.58 curl -L does not send a custom Authorization header to another host
  # (only --location-trusted would), as the mirror drops it (oci.go:103).
  fetch dockerhub-blob "https://registry-1.docker.io/v2/$REPO/blobs/$LAYER" -H @"$HDR"
else
  report dockerhub-blob blocked ok "no layer digest to fetch"
fi
rm -f "$HDR"

# 4. The host Docker's own pull of a service image (internal/dockercli/service_image.go:96), anonymous.
if command -v docker >/dev/null; then
  IMG=hello-world:latest
  HAD=0
  docker image inspect "$IMG" >/dev/null 2>&1 && HAD=1
  CFG="$WORK/docker-config"
  mkdir -p "$CFG"
  if timeout 120 docker --config "$CFG" pull -q "$IMG" >/dev/null 2>&1; then report docker-pull ok ok "$IMG"; else report docker-pull blocked ok "$IMG"; fi
  [ "$HAD" = 1 ] || docker image rm "$IMG" >/dev/null 2>&1 || true
else
  report docker-pull blocked ok "no docker on this host"
fi

# 5. npm, as the mirror reads it (cmd/egress/main.go:68): metadata and a tarball.
fetch npm-metadata https://registry.npmjs.org/left-pad
fetch npm-tarball https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz

# 6. The repository download: the tarball API redirecting to codeload (internal/gitsource/github.go:57), and codeload itself.
fetch github-api-tarball https://api.github.com/repos/octocat/Hello-World/tarball/master -H 'Accept: application/vnd.github+json'
fetch github-codeload https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master
fetch github-release-asset https://github.com/cli/cli/releases/download/v2.40.0/gh_2.40.0_checksums.txt

# 7. The mirror's other upstreams (cmd/egress/main.go:66-70, internal/mirror/artifacts.go, goproxy.go).
fetch pypi-index https://pypi.org/simple/pip/
reach pypi-files ok https://files.pythonhosted.org/
fetch go-proxy https://proxy.golang.org/github.com/google/uuid/@v/list
fetch go-module-zip https://proxy.golang.org/github.com/google/uuid/@v/v1.6.0.zip
fetch go-sumdb https://sum.golang.org/latest
reach artifacts-gcs ok https://storage.googleapis.com/
reach artifacts-prisma ok https://binaries.prisma.sh/
reach artifacts-cypress ok https://cdn.cypress.io/
reach artifacts-mongodb ok https://fastdl.mongodb.org/

# 8. OS packages an image build's RUN step installs (every claim's base list).
reach apt-debian ok http://deb.debian.org/debian/dists/stable/Release -I
reach apt-ubuntu ok http://archive.ubuntu.com/ubuntu/dists/noble/Release -I
reach apk-alpine ok https://dl-cdn.alpinelinux.org/alpine/latest-stable/main/x86_64/APKINDEX.tar.gz -I

# 9. What must stay closed: a name on no list, a name on the Kodus deny list, and an address off the list.
reach blocked-offlist-name blocked https://example.com/
reach blocked-denylisted-name blocked https://pastebin.com/
OFF_IP=$(dns_a example.com 1.1.1.1)
if [ -n "$OFF_IP" ]; then reach blocked-offlist-ip blocked "https://$OFF_IP/" -k
else report blocked-offlist-ip blocked info "example.com did not resolve through 1.1.1.1: not tested"; fi

# 10. How agent37 enforces the list (unmeasured until this runs): never PASS or FAIL.
if getent hosts example.com >/dev/null 2>&1; then report dns-offlist-name ok info "example.com resolves on the host: DNS is not filtered by name"
else report dns-offlist-name blocked info "example.com does not resolve on the host: DNS is filtered by name"; fi
NPM_IP=$(dns_a registry.npmjs.org 1.1.1.1)
if [ -n "$NPM_IP" ]; then
  # An off-list SNI on an allowed host's address: reached means the fence matches addresses, not names.
  reach sni-offlist-on-allowed-ip ok info https://example.com/ -k --resolve "example.com:443:$NPM_IP"
fi
if [ -n "$OFF_IP" ]; then
  # An allowed SNI on an off-list address: reached means the fence matches SNI only (domain fronting goes through).
  reach sni-allowed-on-offlist-ip ok info https://registry.npmjs.org/ -k --resolve "registry.npmjs.org:443:$OFF_IP"
fi

# 11. The evidence bucket (RUNTIME_FLEET_HOST_ALLOW): reachable, and no other bucket through it.
EVIDENCE_HOST=${EVIDENCE_HOST:-}
if [ -n "$EVIDENCE_HOST" ]; then
  if [[ $EVIDENCE_HOST =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\.s3\.([a-z0-9-]+)\.amazonaws\.com$ ]]; then
    REGION=${BASH_REMATCH[1]}
    # A bucket name no one owns: S3 answers NoSuchBucket for it, AccessDenied for the evidence bucket.
    OTHER="kodus-network-check-absent-$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')"
    # s3err NAME EXPECT URL [curl args...]: blocked, or ok with the HTTP status and S3's error code (never the body).
    s3err() {
      local name=$1 expect=$2 url=$3 out c e
      shift 3
      out="$WORK/s3.xml"
      c=$(curl -sS -o "$out" -A "$UA" --max-time "$T" -w '%{http_code}' "$@" "$url" 2>/dev/null || true)
      e=$(sed -nE 's#.*<Code>([A-Za-z]{1,40})</Code>.*#\1#p' "$out" 2>/dev/null | head -1)
      rm -f "$out"
      if [ "${c:-000}" = 000 ]; then report "$name" blocked "$expect" "$(host_of "$url")"; else report "$name" ok "$expect" "$(host_of "$url") http=$c s3=${e:-none}"; fi
    }
    s3err evidence-bucket ok "https://$EVIDENCE_HOST/"
    EV_IP=$(dns_a "$EVIDENCE_HOST" 1.1.1.1)
    # Another bucket by its own name, then on the evidence bucket's address: reached means the fence opened S3.
    s3err s3-other-bucket-name blocked "https://$OTHER.s3.$REGION.amazonaws.com/"
    s3err s3-path-style-endpoint blocked "https://s3.$REGION.amazonaws.com/$OTHER/"
    if [ -n "$EV_IP" ]; then
      s3err s3-other-bucket-on-evidence-ip blocked "https://$OTHER.s3.$REGION.amazonaws.com/" --resolve "$OTHER.s3.$REGION.amazonaws.com:443:$EV_IP"
    fi
    # The evidence bucket's name on the wire, another bucket in the Host header: s3=NoSuchBucket means S3 routed by the
    # header, which no name or SNI fence can see. Info: only an egress proxy that checks Host closes it.
    s3err s3-host-header-fronting info "https://$EVIDENCE_HOST/" -H "Host: $OTHER.s3.$REGION.amazonaws.com"
  else
    report evidence-bucket blocked ok "EVIDENCE_HOST must be bucket.s3.REGION.amazonaws.com"
  fi
fi

echo "# $FAILS check(s) did not match"
[ "$FAILS" = 0 ]
