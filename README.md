# Foreshock

Foreshock is a VS Code extension for .NET developers on teams that use SonarQube
(Developer Edition or higher). Before you open a pull request it:

1. builds your solution **without restore**, sends a **pull request analysis** of your branch
   (compared with `master`) to your SonarQube server and lists the **code smells** it finds;
2. runs your **unit tests**, sends the **coverage** report with the analysis and tells you whether
   the **quality gate** (for example, coverage on new code) passes. After the first run it runs
   only what changed (for example just the tests you added) and still sends the complete coverage
   ([incremental coverage](docs/incremental-coverage.md)).

You enter the server URL and a personal token once.

**User guide (install from VSIX, connect, the two commands, settings, requirements, limits):
[extension/README.md](extension/README.md).**

> Status: preview (0.2.0). Foreshock is not affiliated with SonarSource. SonarQube and
> SonarScanner are trademarks of SonarSource SA.

## Quick start

1. Download the `.vsix` from [Releases](https://github.com/myclr08/foreshock/releases) and run
   `code --install-extension foreshock-<version>.vsix`.
2. `dotnet tool install --global dotnet-sonarscanner` (or set `foreshock.scannerPath`), and
   `dotnet restore` your solution once.
3. **Foreshock: Connect to SonarQube**: server URL, then a user token with Browse and Execute
   Analysis on the project.
4. **Foreshock: Analyze Changes (Code Smells)** or **Foreshock: Run Tests & Check Quality Gate**.

Both commands analyze the same pull request (`foreshock-<branch>`) on the server, so the later run
replaces the earlier one. Analyze Changes sends no coverage and therefore does not show a quality
gate; the last test run's gate stays visible, marked stale.

## Repository

| Path | |
|---|---|
| `extension/` | The VS Code extension (TypeScript). |
| `docs/DESIGN.md` | Flow, API calls per server version, errors, token security, limits. |
| `docs/sonar-flow.md` | Server and scanner behaviour verified against a local SonarQube. |
| `docs/incremental-coverage.md` | The incremental coverage engine: rules, cache, limits. |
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
and checks that the pull request path stops with the Community error. With
`FORESHOCK_LIVE_INCREMENTAL=1 FORESHOCK_LIVE_TEST_FILE=<test file in the sample repo>` it also adds a
test to that file (use a scratch copy), checks that an incremental run runs only that test, and
that the server's `coverage` / `new_coverage` equal those of a forced full run on the same state.

Releases: push a tag `v<version>` (matching `extension/package.json`); the `Release` workflow
tests, packages and attaches the VSIX to a GitHub release.

## License

MIT, see [LICENSE](LICENSE).
