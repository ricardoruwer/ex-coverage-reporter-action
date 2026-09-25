#!/usr/bin/env node
/**
 * Reads mix test --cover output from coverage_report.log and reports the result
 * three ways: GitHub error annotations for each failing test (with file/line so
 * they render inline), a PR comment with the failing tests and a truncated
 * coverage table (kept under GitHub's 65536-char limit), and a job summary.
 *
 * This script only reports: it always exits 0. The pass/fail verdict is written
 * to $GITHUB_OUTPUT (parsed, tests_success, coverage_success, total_failures,
 * total_coverage) and enforced by a separate step in action.yml, so a GitHub API
 * hiccup or a missing permission can never turn a green build red.
 *
 * Env: GITHUB_TOKEN, GITHUB_REPOSITORY, ISSUE_NUMBER, COVERAGE_THRESHOLD (default 80)
 */

const fs = require("fs");
const https = require("https");

const MAX_BODY_CHARS = 65_000;
const COVERAGE_TABLE_HEADER = "Percentage | Module";
const TRUNCATION_NOTE =
  "\n... (truncated — run mix test --cover locally for full report)";

// A GitHub annotation message is capped (~4 KiB); keep well under it.
const MAX_ANNOTATION_CHARS = 3_000;
// The comment lists failing tests in full; cap each block and the count so a
// large failure burst cannot blow the comment's char budget on its own.
const MAX_FAILURES_IN_COMMENT = 20;
const MAX_FAILURE_DETAIL_CHARS = 1_500;

const NOISE_LINE_PATTERNS = [
  /^Analysis includes data from imported files$/,
  /\.coverdata/,
  /^Generated HTML coverage results in /,
  /^Coverage test failed, threshold not met/,
  /^\s*Coverage:\s+[\d.]+%\s*$/,
  /^\s*Threshold:\s+[\d.]+%\s*$/,
];

// ExUnit colourises output when it thinks it is on a TTY; strip the escape codes
// so parsing does not depend on whether colour happened to be on.
function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function stripCoverageTableNoise(table) {
  return table
    .split("\n")
    .filter((line) => !NOISE_LINE_PATTERNS.some((re) => re.test(line.trim())))
    .join("\n")
    .trim();
}

// A failure block ends at the next block, the run summary, or the coverage table.
const FAILURE_TERMINATOR =
  /^(Finished in |Randomized with seed|Percentage \| Module|\d+ (?:doctests?|tests?|properties|failures?)[,\s])/;
const FAILURE_HEADER = /^\s{0,6}(\d+)\)\s+((?:test|doctest|property) .+)$/;
// The first repo-relative `path.exs:line` in a block is the test's own location.
const LOCATION_LINE = /(?:^|\s)((?:[\w.\-/]+\/)?[\w.\-]+\.exs?):(\d+)/;

/**
 * Parses each ExUnit failure block into { index, name, module, file, line, detail }.
 * Works on the whole log, independent of whether the coverage table is present,
 * so test failures are still reported when coverage parsing fails.
 */
function parseFailures(content) {
  const lines = stripAnsi(content).split("\n");
  const failures = [];
  let current = null;

  const flush = () => {
    if (current) {
      failures.push(finalizeFailure(current));
      current = null;
    }
  };

  for (const line of lines) {
    const header = line.match(FAILURE_HEADER);
    if (header) {
      flush();
      current = { index: parseInt(header[1], 10), header: header[2].trim(), body: [] };
      continue;
    }

    if (current) {
      if (FAILURE_TERMINATOR.test(line.trim())) {
        flush();
        continue;
      }
      current.body.push(line);
    }
  }

  flush();
  return failures;
}

function finalizeFailure({ index, header, body }) {
  const moduleMatch = header.match(/\(([^()]+)\)\s*$/);
  const module = moduleMatch ? moduleMatch[1] : "";
  const name = moduleMatch ? header.slice(0, moduleMatch.index).trim() : header;

  let file = "";
  let line = "";
  for (const bodyLine of body) {
    const loc = bodyLine.match(LOCATION_LINE);
    if (loc) {
      file = loc[1];
      line = loc[2];
      break;
    }
  }

  return { index, name, module, file, line, detail: dedent(body) };
}

// ExUnit indents failure detail; drop surrounding blank lines and the common
// indent so the reproduced block reads cleanly in a comment and an annotation.
function dedent(body) {
  const trimmed = [...body];
  while (trimmed.length && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  while (trimmed.length && trimmed[0].trim() === "") trimmed.shift();
  if (trimmed.length === 0) return "";

  const indent = Math.min(
    ...trimmed
      .filter((l) => l.trim() !== "")
      .map((l) => l.match(/^\s*/)[0].length),
  );
  return trimmed.map((l) => l.slice(indent)).join("\n");
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

function parseCoverageLog(content) {
  const failuresMatch = content.match(/(\d+) failure[s]?/);
  const totalFailures = failuresMatch ? parseInt(failuresMatch[1], 10) : 0;

  const totalPctMatch = content.match(/\s+(\d+\.\d+)%\s+\|\s+Total/);
  const totalCoverage = totalPctMatch ? parseFloat(totalPctMatch[1]) : 0;

  const tableStart = content.indexOf(COVERAGE_TABLE_HEADER);
  if (tableStart === -1) return null;
  const rawTable = content.slice(tableStart).trim();
  const coverageTable = stripCoverageTableNoise(rawTable);

  const summaryMatch = content.match(/Finished in [^\n]+/);
  const summary = summaryMatch ? summaryMatch[0] : "";

  const seedMatch = content.match(
    /Running ExUnit with seed: \d+, max_cases: \d+/,
  );
  const randomizedSeed = seedMatch ? seedMatch[0] : "";

  const testsMatch = content.match(/(\d+) test[s]?/);
  const tests = testsMatch && testsMatch[1] ? testsMatch[1] : "?";

  return {
    summary,
    randomizedSeed,
    tests,
    totalFailures,
    totalCoverage,
    coverageTable,
    failures: parseFailures(content),
  };
}

// GitHub workflow-command escaping: message data and property values need
// different escapes (see the toolkit's command spec).
function escapeData(value) {
  return String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeProperty(value) {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function buildFailureAnnotations(failures) {
  return failures.map((failure) => {
    const props = [];
    if (failure.file) props.push(`file=${escapeProperty(failure.file)}`);
    if (failure.line) props.push(`line=${escapeProperty(failure.line)}`);
    props.push(`title=${escapeProperty(`Test failed: ${failure.name}`)}`);

    const heading = failure.module
      ? `${failure.name} (${failure.module})`
      : failure.name;
    const message = truncate(`${heading}\n\n${failure.detail}`, MAX_ANNOTATION_CHARS);

    return `::error ${props.join(",")}::${escapeData(message)}`;
  });
}

function renderFailures(failures) {
  const shown = failures.slice(0, MAX_FAILURES_IN_COMMENT);

  const blocks = shown.map((failure) => {
    const location = failure.file
      ? ` — \`${failure.file}${failure.line ? `:${failure.line}` : ""}\``
      : "";
    const heading = `**${failure.index}) ${failure.name}**${
      failure.module ? ` _(${failure.module})_` : ""
    }${location}`;
    const detail = truncate(failure.detail, MAX_FAILURE_DETAIL_CHARS);
    return `${heading}\n\n\`\`\`\n${detail}\n\`\`\``;
  });

  const more =
    failures.length > shown.length
      ? `\n_… and ${failures.length - shown.length} more; see the full log._\n`
      : "";

  return `<details open>
<summary>❌ Failing tests (${failures.length})</summary>

${blocks.join("\n\n")}
${more}</details>
`;
}

function buildComment(data, coverageThreshold) {
  const testsSuccess = data.totalFailures === 0;
  const coverageSuccess = data.totalCoverage >= coverageThreshold;
  const status = (ok) => (ok ? ":white_check_mark:" : ":x:");
  const failures = data.failures || [];

  const head = `### Tests summary

${data.summary}
${data.randomizedSeed}

${status(testsSuccess)} **${data.totalFailures} failures** (${data.tests} tests)
${status(coverageSuccess)} **${data.totalCoverage}% coverage** (${coverageThreshold}% minimum)
`;

  const failuresSection = failures.length ? `\n${renderFailures(failures)}` : "";
  const coverageSection = (table) => `
<details>
<summary>Coverage details</summary>

\`\`\`
${table}
\`\`\`
</details>
`;

  let body = head + failuresSection + coverageSection(data.coverageTable);

  // Failing tests are the point of the comment, so give the coverage table
  // whatever room is left rather than the other way round.
  if (body.length > MAX_BODY_CHARS) {
    const fixed = head + failuresSection + coverageSection("");
    const budget = MAX_BODY_CHARS - fixed.length - TRUNCATION_NOTE.length;
    const table =
      budget > 0
        ? data.coverageTable.slice(0, budget) + TRUNCATION_NOTE
        : TRUNCATION_NOTE.trim();
    body = head + failuresSection + coverageSection(table);
  }

  // Even the failures section alone can exceed the limit on a large burst.
  if (body.length > MAX_BODY_CHARS) {
    body = body.slice(0, MAX_BODY_CHARS - TRUNCATION_NOTE.length) + TRUNCATION_NOTE;
  }

  return { body, testsSuccess, coverageSuccess };
}

function warn(message) {
  console.log(`::warning::${message}`);
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;

  fs.appendFileSync(file, `${name}=${value}\n`);
}

function writeStepSummary(body) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;

  try {
    fs.appendFileSync(file, `${body}\n`);
  } catch (err) {
    warn(`Could not write the job summary: ${err.message}`);
  }
}

function ghRequest(method, path, body, token) {
  const url = new URL(path, "https://api.github.com");
  const opts = {
    hostname: url.hostname,
    path: url.pathname + url.search,
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "ex-coverage-reporter-comment",
    },
  };
  if (body) {
    opts.headers["Content-Type"] = "application/json";
    opts.headers["Content-Length"] = Buffer.byteLength(body);
  }

  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        try {
          const json = data ? JSON.parse(data) : {};
          if (res.statusCode >= 400)
            reject(
              new Error(
                `GitHub API ${res.statusCode}: ${json.message || data}`,
              ),
            );
          else resolve(json);
        } catch (e) {
          reject(new Error(`Parse response: ${e.message}`));
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function postComment(body) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const issueNumber = process.env.ISSUE_NUMBER;

  // No PR in context (a push build, for instance) — there is nothing to comment on.
  if (!token || !repo || !issueNumber) {
    console.log("No PR comment context; skipping the coverage comment.");
    return;
  }

  const [owner, repoName] = repo.split("/");

  try {
    const comments = await ghRequest(
      "GET",
      `/repos/${owner}/${repoName}/issues/${issueNumber}/comments`,
      null,
      token,
    );

    const existing = Array.isArray(comments)
      ? comments.find((c) => c.body && c.body.includes("### Tests summary"))
      : null;

    if (existing) {
      await ghRequest(
        "PATCH",
        `/repos/${owner}/${repoName}/issues/comments/${existing.id}`,
        JSON.stringify({ body }),
        token,
      );
      console.log("Updated coverage comment");
    } else {
      await ghRequest(
        "POST",
        `/repos/${owner}/${repoName}/issues/${issueNumber}/comments`,
        JSON.stringify({ body }),
        token,
      );
      console.log("Created coverage comment");
    }
  } catch (err) {
    warn(`Could not post the coverage comment: ${err.message}`);
  }
}

async function main() {
  const threshold = parseInt(process.env.COVERAGE_THRESHOLD || "80", 10);
  const logPath = process.argv[2] || "coverage_report.log";

  if (!fs.existsSync(logPath)) {
    warn(`Coverage log not found: ${logPath}`);
    setOutput("parsed", "false");
    return;
  }

  // Strip colour once so every parser below sees plain text regardless of
  // whether ExUnit thought it was writing to a terminal.
  const content = stripAnsi(fs.readFileSync(logPath, "utf8"));

  // Emit the failing-test annotations first and unconditionally: they are the
  // most useful output and must survive even when the coverage table is missing
  // (e.g. a compile error) and the parse below bails out.
  const failures = parseFailures(content);
  for (const annotation of buildFailureAnnotations(failures)) {
    console.log(annotation);
  }

  const data = parseCoverageLog(content);
  if (!data) {
    warn(`Could not parse the coverage report in ${logPath}`);
    setOutput("parsed", "false");
    return;
  }

  const { body, testsSuccess, coverageSuccess } = buildComment(data, threshold);

  // Write the verdict before commenting: the enforcing step needs it even when
  // the GitHub API call below goes wrong.
  setOutput("parsed", "true");
  setOutput("tests_success", String(testsSuccess));
  setOutput("coverage_success", String(coverageSuccess));
  setOutput("total_failures", String(data.totalFailures));
  setOutput("total_coverage", String(data.totalCoverage));

  writeStepSummary(body);
  await postComment(body);
}

if (require.main === module) {
  main().catch((err) => {
    warn(`Coverage reporter failed: ${err.message}`);
  });
}

module.exports = {
  stripAnsi,
  parseFailures,
  parseCoverageLog,
  buildComment,
  buildFailureAnnotations,
  renderFailures,
};
