import { Template, waitForPort } from 'e2b';

const shadowsocksVersion = '1.24.0';
const downloadUrl = `https://github.com/shadowsocks/shadowsocks-rust/releases/download/v${shadowsocksVersion}/shadowsocks-v${shadowsocksVersion}.x86_64-unknown-linux-gnu.tar.xz`;

// Deterministic evidence pass (RunAnalyzersStage). Baked into the image rather
// than installed per review: downloading a binary inside the review would add
// seconds to every PR. Pinned — an unpinned scanner changes findings under us
// between reviews, and the versions here must match docker/Dockerfile so the
// E2B and local sandboxes cannot drift apart.
//
// x86_64 only, which is what E2B runs. The worker image builds both arches.

// betterleaks and osv-scanner are built from their tagged source rather than
// taken from the release binaries: those were linked with a Go and with
// libraries that have since had security fixes. Same versions, commits and
// module bumps as the analyzer-build stage of docker/Dockerfile and
// apps/runtime-cell/sandbox-image/Dockerfile. The Go toolchain is the
// official archive, checked by sha256, and removed after the build.
const goVersion = '1.27.5';
const goSha256 = '174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91';
const betterleaksVersion = '1.10.1';
const betterleaksCommit = '39d5bdcf34db54e944facac5cf6e8b03db5e2b99';
const osvScannerVersion = '2.7.1';
const osvScannerCommit = '02f96a40691c2d155fdda799af436e111231e365';

// Structural search for custom review agents (the `astGrep` tool). Only the
// `ast-grep` binary is installed: on Linux `sg` is util-linux's setgroups.
const astGrepVersion = '0.45.3';
const astGrepUrl = `https://github.com/ast-grep/ast-grep/releases/download/${astGrepVersion}/app-x86_64-unknown-linux-gnu.zip`;

// osv-scanner queries the OSV.dev API at run time, so it needs egress from the
// sandbox — through the Shadowsocks proxy on the production template below.
const installSecurityTools = [
    `wget -O go.tar.gz https://go.dev/dl/go${goVersion}.linux-amd64.tar.gz`,
    `echo "${goSha256}  go.tar.gz" | sha256sum -c -`,
    'tar -xzf go.tar.gz && rm go.tar.gz',
    `git clone -q -c advice.detachedHead=false --depth 1 --branch v${betterleaksVersion} https://github.com/betterleaks/betterleaks bl-src`,
    `test "$(git -C bl-src rev-parse HEAD)" = "${betterleaksCommit}"`,
    '(cd bl-src && ../go/bin/go get github.com/klauspost/compress@v1.20.2 golang.org/x/net@v0.64.0)',
    `(cd bl-src && CGO_ENABLED=0 ../go/bin/go build -trimpath -ldflags "-s -w -X github.com/betterleaks/betterleaks/version.Version=${betterleaksVersion}" -o ../betterleaks .)`,
    `git clone -q -c advice.detachedHead=false --depth 1 --branch v${osvScannerVersion} https://github.com/google/osv-scanner osv-src`,
    `test "$(git -C osv-src rev-parse HEAD)" = "${osvScannerCommit}"`,
    '(cd osv-src && ../go/bin/go get golang.org/x/net@v0.64.0)',
    `(cd osv-src && CGO_ENABLED=0 ../go/bin/go build -trimpath -ldflags "-s -w -X github.com/google/osv-scanner/v2/internal/version.OSVVersion=${osvScannerVersion} -X github.com/google/osv-scanner/v2/cmd/osv-scanner/internal/cmd.commit=${osvScannerCommit}" -o ../osv-scanner ./cmd/osv-scanner)`,
    'go/bin/go clean -modcache -cache && rm -rf go bl-src osv-src',
    'sudo mv betterleaks osv-scanner /usr/local/bin/',
    `wget -O ast-grep.zip ${astGrepUrl}`,
    'unzip -o ast-grep.zip ast-grep',
    'chmod +x ast-grep',
    'sudo mv ast-grep /usr/local/bin/',
];

// Transparent proxy: all outbound TCP traffic is routed through the Shadowsocks server
// so git fetch, curl, etc. automatically use the proxy without any extra configuration.
export const kodusTemplate = Template()
    .fromBaseImage()
    .aptInstall(['ca-certificates', 'iptables', 'git', 'ripgrep', 'unzip'])
    .runCmd([
        `wget ${downloadUrl}`,
        'tar -xf shadowsocks-*.tar.xz',
        'sudo mv sslocal /usr/local/bin/',
        ...installSecurityTools,
    ])
    // The config holds the proxy's password: root-only, outside the review
    // user's home (ROOT_ONLY_DIR/PROXY_CONFIG_FILE in review-user-privileges).
    .copy('config.json', '/etc/kodus/proxy.json', { user: 'root', mode: 0o600 })
    .copy('iptables-rules.sh', 'iptables-rules.sh', { mode: 0o755 })
    .setStartCmd(
        'sudo sslocal -c /etc/kodus/proxy.json --protocol redir -b 0.0.0.0:12345 --daemonize && sudo ./iptables-rules.sh',
        waitForPort(12345),
    );

/**
 * Benchmark-only template: the review sandbox WITHOUT the egress proxy.
 *
 * The proxy exists so production traffic leaves through a fixed IP; a
 * benchmark run has no such requirement, and requiring `config.json` (a
 * gitignored secret) just to measure rule-pack quality blocks the measurement
 * on infrastructure it does not need. Same base and the same analyzer, so what
 * the benchmark exercises is what production runs.
 *
 * Built under its own alias — it must never replace the production template.
 */
export const kodusBenchmarkTemplate = Template()
    .fromBaseImage()
    .aptInstall(['ca-certificates', 'git', 'ripgrep', 'unzip'])
    .runCmd([...installSecurityTools]);
