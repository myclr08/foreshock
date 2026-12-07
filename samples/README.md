# Samples

- `SmellSample/`: a small .NET 10 solution (`SmellSample.sln`) with a class library
  (`src/SmellSample`), a library it references (`src/SmellSample.Abstractions`, constants only, so
  the project graph has a dependency to order) and two xUnit test projects that use `coverlet.collector`
  (`tests/SmellSample.Tests`, `tests/SmellSample.Text.Tests`). This is the clean, fully tested
  baseline.
- `smell-commit/`: files copied over the baseline as a second commit. They add deliberate code
  smells (S1481 unused local, S1172 unused parameter, S3776 cognitive complexity, S1135 TODO)
  and new code that is only partly covered by tests.

`scripts/dev-sonar/make-sample-repo.sh` turns both into a scratch git repository and analyses
them. See `scripts/dev-sonar/README.md`.
