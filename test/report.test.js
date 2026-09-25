"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  stripAnsi,
  parseFailures,
  parseCoverageLog,
  buildComment,
  buildFailureAnnotations,
} = require("../report.js");

const COVERAGE_TABLE = `Generating cover results ...

Percentage | Module
-----------|--------------------------
   100.00% | ViAgent.Foo
    75.00% | ViAgent.Bar
-----------|--------------------------
    88.36% | Total`;

const ONE_FAILURE = `Running ExUnit with seed: 123456, max_cases: 24

.......

  1) test completes the product and merges predictions (ViAgent.Workers.AthenaPredictProductTest)
     test/vi_agent/workers/athena_predict_product_test.exs:21
     Assertion with == failed
     code:  assert reloaded.attributes.extra_attributes["pattern"] == "Solid"
     left:  nil
     right: "Solid"
     stacktrace:
       test/vi_agent/workers/athena_predict_product_test.exs:31: (test)


Finished in 2.9 seconds (1.4s async, 1.4s sync)
2 doctests, 1918 tests, 1 failure

Randomized with seed 123456

${COVERAGE_TABLE}
`;

const TWO_FAILURES = `Running ExUnit with seed: 999, max_cases: 8

  1) test resolves the id (ViAgent.ResolverTest)
     test/vi_agent/resolver_test.exs:10
     Assertion with =~ failed
     code:  assert log =~ "ok"
     stacktrace:
       test/vi_agent/resolver_test.exs:12: (test)

  2) doctest ViAgent.Math.add/2 (ViAgent.MathTest)
     test/vi_agent/math_test.exs:1
     Doctest failed
     stacktrace:
       lib/vi_agent/math.ex:5: ViAgent.Math (module)

Finished in 0.4 seconds
10 tests, 2 failures

${COVERAGE_TABLE}
`;

const PASSING = `Running ExUnit with seed: 42, max_cases: 24

................

Finished in 1.0 seconds
0 failures

${COVERAGE_TABLE}
`;

test("parseFailures extracts name, module, location and detail", () => {
  const [failure, ...rest] = parseFailures(ONE_FAILURE);

  assert.equal(rest.length, 0);
  assert.equal(failure.index, 1);
  assert.equal(failure.name, "test completes the product and merges predictions");
  assert.equal(failure.module, "ViAgent.Workers.AthenaPredictProductTest");
  assert.equal(failure.file, "test/vi_agent/workers/athena_predict_product_test.exs");
  assert.equal(failure.line, "21");
  assert.match(failure.detail, /Assertion with == failed/);
  assert.match(failure.detail, /right: "Solid"/);
  // The header line and trailing blank lines are not part of the detail.
  assert.doesNotMatch(failure.detail, /completes the product/);
  assert.doesNotMatch(failure.detail, /\n\s*$/);
});

test("parseFailures handles multiple blocks and doctests", () => {
  const failures = parseFailures(TWO_FAILURES);

  assert.equal(failures.length, 2);
  assert.equal(failures[0].name, "test resolves the id");
  assert.equal(failures[0].file, "test/vi_agent/resolver_test.exs");
  assert.equal(failures[0].line, "10");
  assert.equal(failures[1].name, "doctest ViAgent.Math.add/2");
  assert.equal(failures[1].module, "ViAgent.MathTest");
  assert.equal(failures[1].line, "1");
});

test("parseFailures returns nothing for a passing run", () => {
  assert.deepEqual(parseFailures(PASSING), []);
});

test("parseFailures survives ANSI colour codes", () => {
  const coloured = ONE_FAILURE.replace(
    "  1) test completes",
    "\u001b[31m  1) test completes",
  ).replace("(ViAgent.Workers.AthenaPredictProductTest)", "(ViAgent.Workers.AthenaPredictProductTest)\u001b[0m");

  const failures = parseFailures(coloured);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, "test completes the product and merges predictions");
  assert.equal(failures[0].module, "ViAgent.Workers.AthenaPredictProductTest");
});

test("stripAnsi removes escape sequences", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
});

test("parseCoverageLog reports counts, coverage and the parsed failures", () => {
  const data = parseCoverageLog(ONE_FAILURE);

  assert.equal(data.totalFailures, 1);
  assert.equal(data.totalCoverage, 88.36);
  assert.equal(data.tests, "1918");
  assert.equal(data.failures.length, 1);
  assert.match(data.coverageTable, /Percentage \| Module/);
});

test("parseCoverageLog returns null without a coverage table", () => {
  assert.equal(parseCoverageLog("boom, compile error"), null);
});

test("buildComment lists the failing tests with name and location", () => {
  const data = parseCoverageLog(ONE_FAILURE);
  const { body, testsSuccess, coverageSuccess } = buildComment(data, 80);

  assert.equal(testsSuccess, false);
  assert.equal(coverageSuccess, true);
  assert.match(body, /❌ Failing tests \(1\)/);
  assert.match(body, /test completes the product and merges predictions/);
  assert.match(body, /test\/vi_agent\/workers\/athena_predict_product_test\.exs:21/);
  assert.match(body, /Assertion with == failed/);
});

test("buildComment omits the failing-tests section when all pass", () => {
  const data = parseCoverageLog(PASSING);
  const { body, testsSuccess } = buildComment(data, 80);

  assert.equal(testsSuccess, true);
  assert.doesNotMatch(body, /Failing tests/);
});

test("buildFailureAnnotations emits a GitHub error command with file, line and escaped newlines", () => {
  const [annotation] = buildFailureAnnotations(parseFailures(ONE_FAILURE));

  assert.match(
    annotation,
    /^::error file=test\/vi_agent\/workers\/athena_predict_product_test\.exs,line=21,title=Test failed%3A /,
  );
  assert.match(annotation, /::.*Assertion with == failed/);
  // Newlines in the message are encoded so the annotation stays on one line.
  assert.doesNotMatch(annotation.slice(annotation.indexOf("::", 2)), /\n/);
  assert.match(annotation, /%0A/);
});
