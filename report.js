#!/usr/bin/env node
/**
 * Reads mix test --cover output from coverage_report.log, builds a PR comment
 * with truncated coverage table to stay under GitHub's 65536-char limit,
 * and posts/updates the comment via GitHub API.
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

const NOISE_LINE_PATTERNS = [
  /^Analysis includes data from imported files$/,
  /\.coverdata/,
  /^Generated HTML coverage results in /,
  /^Coverage test failed, threshold not met/,
  /^\s*Coverage:\s+[\d.]+%\s*$/,
  /^\s*Threshold:\s+[\d.]+%\s*$/,
];

function stripCoverageTableNoise(table) {
  return table
    .split("\n")
    .filter((line) => !NOISE_LINE_PATTERNS.some((re) => re.test(line.trim())))
    .join("\n")
    .trim();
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
  };
}

function buildComment(data, coverageThreshold) {
  const testsSuccess = data.totalFailures === 0;
  const coverageSuccess = data.totalCoverage >= coverageThreshold;
  const status = (ok) => (ok ? ":white_check_mark:" : ":x:");

  let body = `### Tests summary

${data.summary}
${data.randomizedSeed}

${status(testsSuccess)} **${data.totalFailures} failures** (${data.tests} tests)
${status(coverageSuccess)} **${data.totalCoverage}% coverage** (${coverageThreshold}% minimum)

<details>
<summary>Coverage details</summary>

\`\`\`
${data.coverageTable}
\`\`\`
</details>
`;

  if (body.length > MAX_BODY_CHARS) {
    const headerLength = body.indexOf("```") + 3 + "\n".length;
    const footerLength = body.length - body.lastIndexOf("```") + 20;
    const maxTable = MAX_BODY_CHARS - headerLength - footerLength;
    const truncated =
      data.coverageTable.slice(0, maxTable) +
      "\n... (truncated — run mix test --cover locally for full report)";
    body = `### Tests summary

${data.summary}
${data.randomizedSeed}

${status(testsSuccess)} **${data.totalFailures} failures** (${data.tests} tests)
${status(coverageSuccess)} **${data.totalCoverage}% coverage** (${coverageThreshold}% minimum)

<details>
<summary>Coverage details</summary>

\`\`\`
${truncated}
\`\`\`
</details>
`;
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

  const data = parseCoverageLog(fs.readFileSync(logPath, "utf8"));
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

  await postComment(body);
}

main().catch((err) => {
  warn(`Coverage reporter failed: ${err.message}`);
});
