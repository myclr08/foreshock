# Foreshock

Foreshock is a VS Code extension for .NET developers on teams that use SonarQube
(Developer Edition or higher). Before you open a pull request it offers three buttons:

1. **Analyze Code Smells**: builds your solution **without restore** (the Sonar analyzers only
   on the projects you changed), sends a **pull request analysis** of your branch (compared with
   `master`) to your SonarQube server and lists the **code smells** it finds, ready to **copy** into
   an AI assistant;
2. **Run Tests & Check Coverage (local)**: runs your **unit tests** with coverlet and computes the
   **coverage on new code** on your machine with SonarQube's formula, against the threshold of your
   quality gate; no scanner, nothing sent;
3. **Full Analysis**: tests, coverage, code smells and the full **quality gate** on the server.

Staged changes count as part of the pull request without a commit (`foreshock.includeChanges`).
Only projects with changed files are analyzed (`foreshock.build.scope`), which roughly halves the
code smells run on a mid-sized solution and gains more on large ones.
You enter the server URL and a personal token once.

**User guide (install from VSIX, connect, the three buttons, settings, requirements, limits):
[extension/README.md](extension/README.md).**

> Status: preview (0.4.0). Foreshock is not affiliated with SonarSource. SonarQube and
> SonarScanner are trademarks of SonarSource SA.

## Quick start

1. Download the `.vsix` from [Releases](https://github.com/myclr08/foreshock/releases) and run
   `code --install-extension foreshock-<version>.vsix`.
2. `dotnet tool install --global dotnet-sonarscanner` (or set `foreshock.scannerPath`), and
   `dotnet restore` your solution once.
3. **Foreshock: Connect to SonarQube**: server URL, then a user token with Browse and Execute
   Analysis on the project.
4. **Foreshock: Analyze Code Smells**, **Foreshock: Run Tests & Check Coverage (local)** or
   **Foreshock: Full Analysis (Code Smells + Coverage + Quality Gate)**.

The two scanner commands analyze the same pull request (`foreshock-<branch>`) on the server, so the
later run replaces the earlier one. Analyze Code Smells sends no coverage and therefore does not
show a quality gate; the last Full Analysis gate stays visible, marked stale.

## Repository

| Path | |
|---|---|
| `extension/` | The VS Code extension (TypeScript). |
| `docs/DESIGN.md` | Flow, API calls per server version, errors, token security, limits. |
| `docs/sonar-flow.md` | Server and scanner behaviour verified against a local SonarQube. |
| `scripts/dev-sonar/` | Local SonarQube for development (Community Build). |
| `samples/` | Sample solution used by the scripts and the live test. |

## Development

```bash
cd extension
npm ci
npm run lint && npm run typecheck && npm test   # ESLint, tsc, vitest unit tests
xvfb-run -a npm run test:integration            # VS Code 1.85 integration test (Linux; no xvfb elsewhere)
npx @vscode/vsce package                        # foreshock-<version>.vsix
```

The opt-in live test runs the real flow (scanner, build, tests, Web API) against a server:

```bash
FORESHOCK_SONAR_URL=http://127.0.0.1:9000 FORESHOCK_SONAR_TOKEN=<token> \
FORESHOCK_SONAR_PROJECT=<key> FORESHOCK_SAMPLE_REPO=<restored git repo> \
[FORESHOCK_SONAR_NOSCAN_TOKEN=<browse-only token>] [FORESHOCK_SCANNER_PATH=<dir>] \
npm run test:live
```

On a Community server (no pull request analysis) it analyzes without pull request parameters
and checks that the pull request path stops with the Community error. Two opt-in tests change the
sample repository, so point `FORESHOCK_SAMPLE_REPO` at a scratch copy:
`FORESHOCK_LIVE_STAGED=1` stages a change and runs all three commands (`end` on the detached
snapshot, the repository identical afterwards, the server's revision is the branch HEAD);
`FORESHOCK_LIVE_COVERAGE_COMPARE=1 FORESHOCK_SONAR_ADMIN_AUTH=<admin>:<password>` checks that the
local new-code coverage equals the server's for the same changed lines (it sets a specific
analysis as the new code baseline and unsets it afterwards); `FORESHOCK_LIVE_SCOPE_COMPARE=1` runs
Analyze Code Smells with the full and the changed build scope after a commit to one project (then
two dependent ones) and checks that the issues on the changed projects are the same. Run the live
suite with a hard limit, for example
`timeout -k 30 900 node node_modules/vitest/vitest.mjs run --config vitest.live.config.mts`
(each analysis is also aborted, process tree included, after 5 minutes).

Releases: push a tag `v<version>` (matching `extension/package.json`); the `Release` workflow
tests, packages and attaches the VSIX to a GitHub release.

## License

MIT, see [LICENSE](LICENSE).
