import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  codeBlock,
  parseDimensions,
  parseMarker,
  parseReview,
  readDimensions,
  renderComment,
} from "./render-review.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures");
const SCRIPT = join(HERE, "render-review.mjs");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const MARKER = "<!-- example-ai-review -->";
const CONTEXT = {
  marker: MARKER,
  headSha: SHA,
  repo: "centrifuge/backend",
  runId: "4242",
};
const DIMENSIONS_INPUT = `
  testing | Testing | sonnet
  architecture | Architecture | sonnet
  security | Security | opus
  hygiene | Hygiene | haiku
`;
const MODELS = parseDimensions(DIMENSIONS_INPUT);

function render(fixture, context = CONTEXT) {
  return renderComment(
    readDimensions(join(FIXTURES, fixture), MODELS),
    context,
  );
}

function summaries(body) {
  return [...body.matchAll(/<summary>(.*)<\/summary>/g)].map((m) => m[1]);
}

// Outside fenced code blocks and code spans, where GitHub renders text live.
function liveText(body) {
  return body
    .replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, "")
    .replace(/`[^`\n]*`/g, "");
}

test("a clean review shows the verdict and the footer only, with no checklist", () => {
  const { verdict, body } = render("clean");
  assert.equal(verdict, "PASS");
  assert.ok(body.startsWith(`${MARKER}\n`));
  assert.match(body, /\*\*Verdict: PASS\*\*\n/);
  assert.doesNotMatch(body, /<details>|- \[[ x]\]|\| *#/);
  assert.match(
    body,
    /<sub>Reviewed \[`01234567`\]\(https:\/\/github\.com\/centrifuge\/backend\/commit\/0123456789abcdef/,
  );
  assert.match(
    body,
    /\[run 4242\]\(https:\/\/github\.com\/centrifuge\/backend\/actions\/runs\/4242\)/,
  );
  assert.match(
    body,
    /Testing `sonnet`, Architecture `sonnet`, Security `opus`, Hygiene `haiku`/,
  );
});

test("each finding is its own section, worst first, with counts per severity", () => {
  const { verdict, body } = render("findings");
  assert.equal(verdict, "BLOCK");
  assert.match(
    body,
    /\*\*Verdict: BLOCK\*\* · 🔴 1 block · 🔵 2 suggestions\n/,
  );
  const titles = summaries(body);
  assert.deepEqual(
    titles.map((t) => t.split(":")[0]),
    [
      "🔴 Block · Security, Testing",
      "🔵 Suggestion · Security",
      "🔵 Suggestion · Hygiene",
      "What could not be reviewed",
    ],
  );
});

test("two dimensions flagging overlapping lines of one file share a section under the worse severity", () => {
  const { body } = render("findings");
  const section = body.split("\n</details>\n")[0];
  assert.match(
    section,
    /Security, Testing: FooController\.create sets the session cookie without <code>Secure<\/code>/,
  );
  assert.match(
    section,
    /- \*\*Also raised by Testing:\*\* 🟠 FooController\.create sets a session cookie without a security test/,
  );
  assert.match(
    section,
    /- \*\*Where:\*\* \[`apps\/private-api\/src\/interfaces\/http\/controllers\/foo\.controller\.ts:45`\]\(https:\/\/github\.com\/centrifuge\/backend\/blob\/0123456789abcdef0123456789abcdef01234567\/apps\/private-api\/src\/interfaces\/http\/controllers\/foo\.controller\.ts#L45\), `FooController\.create`/,
  );
});

test("a pipe, HTML and an @name in a finding render as text", () => {
  const { body } = render("findings");
  const live = liveText(body);
  assert.doesNotMatch(live, /@[A-Za-z0-9]/, "no live mention");
  assert.doesNotMatch(live, /<(b|img|script)\b/, "no live HTML");
  assert.doesNotMatch(live, /[^\\]\|/, "no bare pipe");
  assert.match(
    body,
    /access logs \\\| proxy logs; ask @\u200balice to confirm\./,
  );
  assert.match(
    body,
    /reads the token from a &lt;b&gt;query&lt;\/b&gt; parameter/,
  );
  assert.match(body, /, see @\u200bbob<\/summary>/);
  assert.match(body, /`sameSite: 'strict'` &lt;img src=x&gt;\./);
});

test("evidence keeps its text in a fence it cannot close", () => {
  const { body } = render("findings");
  assert.match(
    body,
    /\n````ts\nres\.cookie\('foo_session', token, \{ httpOnly: true \}\) \/\/ <\/details> ``` @carol\n````\n/,
  );
  assert.equal(codeBlock("a ````` b", ""), "``````\na ````` b\n``````");
});

test("what could not be reviewed lists each dimension's notes and the findings that could not be read", () => {
  const { body } = render("findings");
  const section = body.split(
    "<summary>What could not be reviewed</summary>",
  )[1];
  assert.match(
    section,
    /- \*\*Security:\*\* `SessionPort` lives in a package outside the review's scope\./,
  );
  assert.match(section, /- \*\*Hygiene:\*\* 1 finding could not be read\./);
});

test("a dimension with no file or unreadable JSON is listed as not reviewed, and the others still count", () => {
  const dimensions = readDimensions(join(FIXTURES, "clean"), MODELS);
  dimensions[0].review = undefined;
  dimensions[1].review = parseReview("VERDICT: PASS\n| 1 | Architecture |");
  dimensions[2].review = parseReview(
    readFileSync(join(FIXTURES, "findings", "pr-review-security.json"), "utf8"),
  );
  const { verdict, body } = renderComment(dimensions, CONTEXT);
  assert.equal(verdict, "BLOCK");
  assert.match(body, /- \*\*Testing:\*\* no review was written\./);
  assert.match(
    body,
    /- \*\*Architecture:\*\* the review is not shown: its JSON could not be read/,
  );
});

test("a finding's severity raises a verdict that understates it", () => {
  const review = parseReview(
    JSON.stringify({
      verdict: "PASS",
      findings: [{ severity: "BLOCK", title: "Drops a table" }],
    }),
  );
  const dimensions = readDimensions(join(FIXTURES, "clean"), MODELS);
  dimensions[3].review = review;
  assert.equal(renderComment(dimensions, CONTEXT).verdict, "BLOCK");
});

test("findings past GitHub's comment size are cut and counted", () => {
  const findings = Array.from({ length: 40 }, (_, i) => ({
    severity: "SUGGESTION",
    title: `Finding ${i}`,
    evidence: "x".repeat(5_000),
  }));
  const dimensions = readDimensions(join(FIXTURES, "clean"), MODELS);
  dimensions[0].review = parseReview(
    JSON.stringify({ verdict: "PASS", findings }),
  );
  const { body } = renderComment(dimensions, CONTEXT);
  assert.ok(body.length < 65_536);
  const shown = summaries(body).length;
  assert.match(body, new RegExp(`${40 - shown} more findings are not shown`));
  assert.match(body, /<sub>Reviewed/);
});

test("the script writes the comment and the verdict output the workflow reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-review-"));
  try {
    cpSync(join(FIXTURES, "findings"), dir, { recursive: true });
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    execFileSync("node", [SCRIPT], {
      stdio: "pipe",
      env: {
        ...process.env,
        OUT_DIR: dir,
        GITHUB_OUTPUT: output,
        HEAD_SHA: SHA,
        GITHUB_REPOSITORY: "centrifuge/backend",
        GITHUB_RUN_ID: "4242",
        GITHUB_SERVER_URL: "https://github.com",
        REVIEW_DIMENSIONS: DIMENSIONS_INPUT,
        REVIEW_MARKER: MARKER,
      },
    });
    assert.equal(readFileSync(output, "utf8"), "verdict=BLOCK\n");
    const body = readFileSync(join(dir, "pr-review.md"), "utf8");
    assert.equal(body.split("\n")[0], MARKER);
    assert.match(body, /Security `opus`/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dimensions input names each dimension's file, label and model", () => {
  assert.deepEqual(parseDimensions("observable | Observable & data | sonnet\n\nhygiene|Hygiene"), [
    { id: "observable", label: "Observable &amp; data", model: "sonnet" },
    { id: "hygiene", label: "Hygiene", model: "" },
  ]);
  assert.throws(() => parseDimensions(""), /none given/);
  assert.throws(() => parseDimensions("../etc | Etc"), /not a dimension id/);
  assert.throws(() => parseDimensions("a | A\na | B"), /listed twice/);
  assert.throws(() => parseDimensions("a"), /has no label/);
});

test("a marker that is not a plain HTML comment is refused", () => {
  assert.equal(parseMarker(" <!-- apps-invest-ai-review --> "), "<!-- apps-invest-ai-review -->");
  assert.throws(() => parseMarker(""), /marker/);
  assert.throws(() => parseMarker("<!-- a --> <b>"), /marker/);
  assert.throws(
    () => renderComment(readDimensions(join(FIXTURES, "clean"), MODELS), { ...CONTEXT, marker: undefined }),
    /marker/,
  );
});
