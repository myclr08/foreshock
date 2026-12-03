# dev-sonar: local SonarQube test server

A root-less, Docker-less SonarQube **Community Build** for developing and testing Foreshock
against a real server. Everything lives under `<repo>/.dev-sonar/` (gitignored).

- SonarQube Community Build **26.2.0.119303**: the build closest to SonarQube Server
  2026.1 LTA (2026.1.0.119033), so the Web API is the same generation.
- Temurin **JDK** 21 (a JRE is not enough, see below), downloaded as a tarball.
- SonarScanner for .NET 12.1.0 and dotnet-coverage 18.12.0 as local .NET tools in
  `.dev-sonar/tools/` (nothing is installed globally).
- No third-party plugins. Community Build has **no branch or pull request analysis**;
  see [`docs/sonar-flow.md`](../../docs/sonar-flow.md) for what that means for testing.

## Requirements

`bash`, `curl`, `unzip`, `tar`, `sha256sum`, `jq`, `git`, .NET SDK 8+ (tested with 10.0.108),
Linux x64, about 3.5 GB of disk, port 9000 free, `vm.max_map_count >= 262144`
(Elasticsearch) and `ulimit -n >= 131072`.

## Usage

```bash
scripts/dev-sonar/setup.sh            # download (checksums verified), extract, configure
scripts/dev-sonar/start.sh            # start in the background, wait until UP (~20 s)
scripts/dev-sonar/bootstrap.sh        # admin password, users, project, tokens -> .dev-sonar/env
scripts/dev-sonar/make-sample-repo.sh # scratch git repo + two real analyses
scripts/dev-sonar/status.sh           # process state, /api/system/status, version
scripts/dev-sonar/stop.sh             # graceful stop
```

All scripts are idempotent. From an empty `.dev-sonar/` the four commands above take about
75 s (most of it downloading ~1 GB). `bootstrap.sh` regenerates both tokens on every run.

Web UI: <http://127.0.0.1:9000> (bound to loopback only). The admin login is `admin` with the
local development password set in `common.sh` (`DEV_SONAR_ADMIN_PASSWORD`, overridable).

### `.dev-sonar/env`

Written by `bootstrap.sh` with mode 600; `source` it in a shell:

| Variable | Value |
| --- | --- |
| `SONAR_HOST_URL` | `http://127.0.0.1:9000` |
| `SONAR_PROJECT_KEY` | `foreshock-sample` |
| `DEV_SONAR_TOKEN` | user token of `foreshock-dev` (Browse, See Source Code, Execute Analysis on the project) |
| `DEV_SONAR_NOSCAN_TOKEN` | user token of `foreshock-noscan` (Browse and See Source Code only) |

The token variables are deliberately **not** called `SONAR_TOKEN`: the scanner's `end` step
reads `SONAR_TOKEN` from the environment, which would hide token-passing bugs.

`bootstrap.sh` also removes the global "Execute Analysis" and "Create Projects" permissions that
Community gives every user through the `sonar-users` group, so permissions look like a typical
company server (analysis rights granted per project).

### `make-sample-repo.sh`

1. Deletes and recreates project `foreshock-sample` (main branch `master`) and sets its new code
   definition to *previous version*.
2. Copies [`samples/SmellSample`](../../samples/SmellSample) into
   `.dev-sonar/work/sample-repo`, commits on `master`, and runs analysis 1 (`/v:1.0`).
3. Creates branch `feature/smells`, overlays [`samples/smell-commit`](../../samples/smell-commit)
   (S1481, S1172, S3776, S1135 and partly covered new code), commits, and runs analysis 2
   (`/v:1.1`). On Community it updates the main branch, so everything from analysis 2 is
   new code.
4. Prints the quality gate (expected: `ERROR`, with `new_coverage` about 19.5 % and 5 new
   issues).

Options: `--coverage coverlet` (default, OpenCover via `coverlet.collector`) or
`--coverage dotnet-coverage` (VS coverage XML).
Logs go to `.dev-sonar/work/logs/`, step timings to `.dev-sonar/work/timings.txt`.

## Layout of `.dev-sonar/`

```
downloads/   archives and .sha256 files
jdk/         Temurin JDK (extracted into its own directory)
sonarqube/   SonarQube distribution (extracted into its own directory)
data/ logs/ temp/   server state (kept outside the distribution)
tools/       dotnet-sonarscanner, dotnet-coverage
work/        sample-repo/, logs/, timings.txt
env          URL, project key, tokens
```

The scanner keeps its own cache (provisioned JRE, analyzer plugins) in `~/.sonar/cache`.

## Troubleshooting

- **Elasticsearch exits at once with `Module jdk.jlink not found`**: the server was started with
  a JRE. SonarQube 2026.1 and recent Community Builds need a full JDK. `setup.sh` downloads one.
- **Changing `SONARQUBE_VERSION`**: `setup.sh` re-extracts the distribution but keeps `data/`.
  Upgrades migrate the database; for a downgrade, `stop.sh` and `rm -rf .dev-sonar/data` first.
- **Start fails**: see `.dev-sonar/logs/` (`sonar.log`, `es.log`, `web.log`, `ce.log`) and
  `.dev-sonar/sonarqube/sonarqube-*/logs/nohup.log` (early Elasticsearch launcher errors only
  appear there).
- **Reset everything**: `stop.sh && rm -rf .dev-sonar`, then run the four commands again.
