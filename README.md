# ex-coverage-reporter-action

GitHub Action that runs `mix test --cover` in Elixir projects and posts a coverage summary as a comment on the PR.

## Usage

In your repo's workflow (e.g. `.github/workflows/ci.yml`), add a job that uses [setup-beam](https://github.com/erlef/setup-beam) and this action:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: erlef/setup-beam@v1
        with:
          elixir-version: '1.15.0'
          otp-version: '26.0'

      - name: Run tests & coverage
        uses: ricardoruwer/ex-coverage-reporter-action@v2
        with:
          github-token: ${{ github.token }}
          coverage-threshold: 80
```

The action runs `mix test --cover` and parses the output. On pull requests it also posts (or updates) a single comment with the test summary and coverage table. The job fails if tests fail or coverage is below the threshold.

When tests fail, the action names them: each failing test becomes a GitHub error annotation (rendered inline on the file, with the test's location and reason), the PR comment gets a **Failing tests** section with the reproduced ExUnit block, and the same summary is written to the job summary — so a failure no longer shows up as just a count.

## Development

`report.js` has no runtime dependencies. Its parsing and comment-building are covered by tests (Node's built-in runner, no install needed):

```bash
node --test
```

## Reporting vs. failing the build

These are two separate steps, on purpose:

- **Post coverage comment** only reports. `report.js` always exits 0 and writes its verdict to step outputs, so a GitHub API error, a rate limit, or a missing `pull-requests: write` permission logs a warning instead of turning a green build red.
- **Enforce tests and coverage** is the gate. It fails the job when the parsed report shows failing tests or coverage below the threshold, or when `mix test` exited non-zero for any reason other than the project's own coverage threshold.

Checking the parsed report matters because `mix test --cover` exits `3` when the *project's* threshold isn't met even if tests also failed — so the exit code alone would hide the test failures.

If the log can't be found or parsed, the step warns and the job falls back to the `mix test` exit code.

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | Yes | - | Token for GitHub API (use `${{ github.token }}`) |
| `coverage-threshold` | No | `80` | Minimum coverage percentage |
| `issue-number` | No | from event | PR/issue number for the comment (auto-detected on `pull_request` events) |

## Requirements

- Elixir/Erlang must be set up in the job before this step (e.g. with `erlef/setup-beam`).
- The project must support `mix test --cover` and produce a coverage table in the output (e.g. ExUnit with coverage configured).

## Threshold behavior

The **action’s** `coverage-threshold` is what decides whether the CI step fails. If your project has a different threshold in `mix.exs` (e.g. `test_coverage: [threshold: 90]`), `mix test --cover` may exit with code 3 when that project threshold isn’t met. This action treats that exit code as non-fatal and still posts the comment; it only fails the job when coverage is below the threshold you set in the action (e.g. 80%). So you can use a lower (or higher) threshold in the action than in the project.

## Versions

Pin `@v2`. Upgrading from `v1` needs no workflow changes beyond the tag.

| Tag | Behavior |
|-----|----------|
| `v2` | Commenting and the pass/fail gate are separate steps. A GitHub API error while commenting warns and lets the build through on its real verdict; failing tests and low coverage still fail the job, in a step named after what it checks. |
| `v1` | A single step both commented and decided the build. Any failure to post the comment failed the job, and a real test failure was reported as a bare `exit code 1` on the commenting step. |

## Publishing

1. Commit to `main` and push.
2. Tag the release and push the tag: `git tag v2 && git push origin v2`.
3. Other repos pin with `ricardoruwer/ex-coverage-reporter-action@v2`, or `@main` to track the latest.

Bumping the major tag (`v1` → `v2`) means consumers have to update their workflow to pick the new code up. For a fix that every consumer should get right away, move the existing major tag instead: `git tag -f v2 && git push origin v2 --force`.
