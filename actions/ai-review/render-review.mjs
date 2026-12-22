// Renders the AI review comment from the JSON each review dimension writes
// (`review-output.md`). Every string in that JSON was written by a model that
// read the pull request, so it is escaped as untrusted text.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SEVERITIES = {
  BLOCK: { rank: 3, icon: "🔴", label: "Block", one: "block", many: "blocks" },
  CONCERN: {
    rank: 2,
    icon: "🟠",
    label: "Concern",
    one: "concern",
    many: "concerns",
  },
  SUGGESTION: {
    rank: 1,
    icon: "🔵",
    label: "Suggestion",
    one: "suggestion",
    many: "suggestions",
  },
};

const VERDICT_RANK = { PASS: 1, CONCERN: 2, BLOCK: 3 };

// GitHub refuses a comment above 65,536 characters; the rest is headroom for
// the footer and the note that findings were cut.
const BODY_LIMIT = 60_000;
const PROSE_LIMIT = 2_000;
const CODE_LIMIT = 6_000;

const LANGUAGES = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  json: "json",
  md: "markdown",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  sh: "bash",
};

function cap(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function str(value) {
  return typeof value === "string" ? value : "";
}

// Text outside code spans: HTML, link brackets, table pipes and `@name` render as
// text. A zero-width space after `@` stops the mention and reads the same.
function escapeText(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([|[\]])/g, "\\$1")
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b");
}

// One line of prose. Code spans are kept as written: GitHub renders their
// content literally, so neither HTML nor a mention inside one is live.
export function inline(value) {
  const text = cap(str(value).replace(/\s+/g, " ").trim(), PROSE_LIMIT);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(/(`+)(.+?)(?<!`)\1(?!`)/g)) {
    out += escapeText(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + escapeText(text.slice(last));
}

// The summary line sits inside the `<details>` HTML block, where GitHub does not
// render Markdown: everything is escaped, and a code span becomes `<code>`.
export function summaryText(value) {
  const text = cap(str(value).replace(/\s+/g, " ").trim(), PROSE_LIMIT);
  const html = (part) =>
    part
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/@(?=[A-Za-z0-9])/g, "@\u200b");
  let out = "";
  let last = 0;
  for (const match of text.matchAll(/(`+)(.+?)(?<!`)\1(?!`)/g)) {
    out += `${html(text.slice(last, match.index))}<code>${html(match[2])}</code>`;
    last = match.index + match[0].length;
  }
  return out + html(text.slice(last));
}

// A fence longer than any backtick run in the code, so the code cannot close it.
export function codeBlock(value, language) {
  const code = cap(str(value).replace(/\s+$/, ""), CODE_LIMIT);
  const longest = Math.max(
    0,
    ...(code.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${code}\n${fence}`;
}

// The caller's `dimensions` input: one `id | Label | model` per line, model
// optional. The id names the file a dimension writes, so it is a plain slug.
export function parseDimensions(text) {
  const dimensions = [];
  for (const line of str(text).split("\n")) {
    if (!line.trim()) continue;
    const [id = "", label = "", model = ""] = line
      .split("|")
      .map((part) => part.trim());
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id))
      throw new Error(
        `dimensions: "${id}" is not a dimension id (lower-case letters, digits and "-")`,
      );
    if (dimensions.some((d) => d.id === id))
      throw new Error(`dimensions: "${id}" is listed twice`);
    if (!label) throw new Error(`dimensions: "${id}" has no label`);
    dimensions.push({
      id,
      label: label
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;"),
      model: model.replace(/[^\w.:-]/g, ""),
    });
  }
  if (!dimensions.length) throw new Error("dimensions: none given");
  return dimensions;
}

// The hidden first line a rerun finds its earlier comment by.
export function parseMarker(value) {
  const marker = str(value).trim();
  if (!/^<!-- [a-z0-9][a-z0-9-]* -->$/.test(marker))
    throw new Error(
      `marker: "${marker}" is not of the form "<!-- name-ai-review -->"`,
    );
  return marker;
}

function isSafePath(path) {
  return /^[A-Za-z0-9._@+/-]+$/.test(path) && !path.split("/").includes("..");
}

function lineNumber(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function readWhere(value) {
  const where = value && typeof value === "object" ? value : {};
  const file = str(where.file).trim();
  const start = lineNumber(where.start_line);
  const end = lineNumber(where.end_line);
  return {
    file,
    start,
    end: start && end && end >= start ? end : start,
    symbol: str(where.symbol)
      .replace(/[`\s]+/g, " ")
      .trim(),
  };
}

// Reads one dimension's file. A finding that cannot be read is counted, not
// guessed at, so the comment can say how many were lost.
export function parseReview(text) {
  let data;
  try {
    data = JSON.parse(
      text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1"),
    );
  } catch (error) {
    return { problem: `its JSON could not be read (${error.message})` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { problem: "it is not a JSON object" };
  }
  const verdict = VERDICT_RANK[data.verdict] ? data.verdict : undefined;
  const findings = [];
  let unreadable = 0;
  for (const finding of Array.isArray(data.findings) ? data.findings : []) {
    if (
      !finding ||
      !SEVERITIES[finding.severity] ||
      !str(finding.title).trim()
    ) {
      unreadable += 1;
      continue;
    }
    findings.push({
      severity: finding.severity,
      title: str(finding.title),
      effect: str(finding.effect),
      trigger: str(finding.trigger),
      where: readWhere(finding.where),
      evidence: str(finding.evidence),
      fix: str(finding.fix),
      fixCode: str(finding.fix_code),
    });
  }
  const notReviewed = (
    Array.isArray(data.not_reviewed) ? data.not_reviewed : []
  )
    .map(str)
    .filter((line) => line.trim());
  if (!verdict)
    notReviewed.unshift(
      "its verdict is missing or not PASS, CONCERN or BLOCK.",
    );
  if (unreadable) {
    notReviewed.push(
      `${unreadable} ${unreadable === 1 ? "finding" : "findings"} could not be read.`,
    );
  }
  return { verdict, findings, notReviewed };
}

function overlaps(a, b) {
  if (!a.file || a.file !== b.file) return false;
  if (a.start && b.start) return a.start <= b.end && b.start <= a.end;
  return Boolean(a.symbol) && a.symbol === b.symbol;
}

function bySeverity(a, b) {
  return SEVERITIES[b.severity].rank - SEVERITIES[a.severity].rank;
}

// Two dimensions that flag the same code get one section, under the worse of the
// two; the other dimension's title stays in it.
export function mergeFindings(findings) {
  const groups = [];
  for (const finding of [...findings].sort(bySeverity)) {
    const group = groups.find(
      (g) =>
        !g.dimensions.includes(finding.dimension) &&
        overlaps(g.primary.where, finding.where),
    );
    if (group) {
      group.dimensions.push(finding.dimension);
      group.others.push(finding);
    } else {
      groups.push({
        primary: finding,
        dimensions: [finding.dimension],
        others: [],
      });
    }
  }
  return groups;
}

function whereLine(where, context) {
  if (!where.file) return where.symbol ? `\`${where.symbol}\`` : "";
  const lines = where.start
    ? `:${where.start}${where.end > where.start ? `-${where.end}` : ""}`
    : "";
  let location = inline(`\`${where.file.replace(/`/g, "")}${lines}\``);
  if (isSafePath(where.file) && context.repo && context.headSha) {
    const anchor = where.start
      ? `#L${where.start}${where.end > where.start ? `-L${where.end}` : ""}`
      : "";
    location = `[${location}](${context.serverUrl}/${context.repo}/blob/${context.headSha}/${where.file}${anchor})`;
  }
  return where.symbol ? `${location}, \`${where.symbol}\`` : location;
}

function languageOf(file) {
  return LANGUAGES[file.split(".").pop()?.toLowerCase() ?? ""] ?? "";
}

function renderFinding(group, labels, context) {
  const finding = group.primary;
  const severity = SEVERITIES[finding.severity];
  const dimensions = group.dimensions.map((id) => labels[id]).join(", ");
  const lines = [
    "<details>",
    `<summary>${severity.icon} ${severity.label} · ${dimensions}: ${summaryText(finding.title)}</summary>`,
    "",
  ];
  if (finding.effect.trim())
    lines.push(`- **Effect:** ${inline(finding.effect)}`);
  if (finding.trigger.trim())
    lines.push(`- **Trigger:** ${inline(finding.trigger)}`);
  const where = whereLine(finding.where, context);
  if (where) lines.push(`- **Where:** ${where}`);
  if (finding.evidence.trim()) {
    lines.push(
      "- **Evidence:**",
      "",
      codeBlock(finding.evidence, languageOf(finding.where.file)),
      "",
    );
  }
  if (finding.fix.trim()) lines.push(`- **Fix:** ${inline(finding.fix)}`);
  if (finding.fixCode.trim()) {
    lines.push(
      "",
      codeBlock(finding.fixCode, languageOf(finding.where.file)),
      "",
    );
  }
  for (const other of group.others) {
    const icon = SEVERITIES[other.severity].icon;
    lines.push(
      `- **Also raised by ${labels[other.dimension]}:** ${icon} ${inline(other.title)}`,
    );
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

function counts(groups) {
  return Object.entries(SEVERITIES)
    .map(([key, severity]) => {
      const n = groups.filter((g) => g.primary.severity === key).length;
      return n
        ? `${severity.icon} ${n} ${n === 1 ? severity.one : severity.many}`
        : "";
    })
    .filter(Boolean)
    .join(" · ");
}

function footer(dimensions, context) {
  const parts = [];
  if (context.headSha) {
    const short = `\`${context.headSha.slice(0, 8)}\``;
    parts.push(
      context.repo
        ? `Reviewed [${short}](${context.serverUrl}/${context.repo}/commit/${context.headSha})`
        : `Reviewed ${short}`,
    );
  }
  if (context.runId && context.repo) {
    parts.push(
      `[run ${context.runId}](${context.serverUrl}/${context.repo}/actions/runs/${context.runId})`,
    );
  }
  const models = dimensions
    .filter((d) => d.model)
    .map((d) => `${d.label} \`${d.model}\``)
    .join(", ");
  if (models) parts.push(models);
  return parts.length ? `<sub>${parts.join(" · ")}</sub>` : "";
}

// `dimensions`: [{ id, label, model, review }] where `review` is parseReview's
// result, or undefined when the dimension wrote no file.
export function renderComment(dimensions, context = {}) {
  context = { serverUrl: "https://github.com", ...context };
  const marker = parseMarker(context.marker);
  context.headSha = /^[0-9a-f]{7,40}$/.test(context.headSha ?? "")
    ? context.headSha
    : "";
  context.repo = /^[\w.-]+\/[\w.-]+$/.test(context.repo ?? "")
    ? context.repo
    : "";
  context.runId = /^\d+$/.test(String(context.runId ?? ""))
    ? String(context.runId)
    : "";
  const labels = Object.fromEntries(dimensions.map((d) => [d.id, d.label]));

  let verdict = "PASS";
  const findings = [];
  const notReviewed = [];
  for (const dimension of dimensions) {
    const review = dimension.review;
    if (!review) {
      notReviewed.push(`**${dimension.label}:** no review was written.`);
      continue;
    }
    if (review.problem) {
      notReviewed.push(
        `**${dimension.label}:** the review is not shown: ${inline(review.problem)}.`,
      );
      continue;
    }
    // A finding's severity counts even when the verdict line understates it.
    const worst = Math.max(
      VERDICT_RANK[review.verdict] ?? 0,
      ...review.findings.map((f) =>
        f.severity === "SUGGESTION" ? 1 : VERDICT_RANK[f.severity],
      ),
    );
    if (worst > VERDICT_RANK[verdict]) {
      verdict = Object.keys(VERDICT_RANK).find(
        (key) => VERDICT_RANK[key] === worst,
      );
    }
    for (const finding of review.findings)
      findings.push({ ...finding, dimension: dimension.id });
    for (const line of review.notReviewed)
      notReviewed.push(`**${dimension.label}:** ${inline(line)}`);
  }

  const groups = mergeFindings(findings);
  const head = [marker, "", "### AI review", ""];
  const summary = counts(groups);
  head.push(
    summary
      ? `**Verdict: ${verdict}** · ${summary}`
      : `**Verdict: ${verdict}**`,
    "",
  );
  const tail = [];
  if (notReviewed.length) {
    tail.push(
      "<details>",
      "<summary>What could not be reviewed</summary>",
      "",
      ...notReviewed.map((line) => `- ${line}`),
      "",
      "</details>",
      "",
    );
  }
  const foot = footer(dimensions, context);
  if (foot) tail.push(foot, "");

  const sections = groups.map((group) => renderFinding(group, labels, context));
  let used = [...head, ...tail].join("\n").length;
  let shown = 0;
  while (
    shown < sections.length &&
    used + sections[shown].length + 2 < BODY_LIMIT
  ) {
    used += sections[shown].length + 2;
    shown += 1;
  }
  const body = [...head];
  for (const section of sections.slice(0, shown)) body.push(section, "");
  if (shown < sections.length) {
    const cut = sections.length - shown;
    body.push(
      `${cut} more ${cut === 1 ? "finding is" : "findings are"} not shown: the comment would pass GitHub's size limit.`,
      "",
    );
  }
  body.push(...tail);
  return { verdict, body: body.join("\n") };
}

export function readDimensions(dir, dimensions) {
  return dimensions.map((dimension) => {
    const file = join(dir, `pr-review-${dimension.id}.json`);
    return {
      ...dimension,
      review: existsSync(file)
        ? parseReview(readFileSync(file, "utf8"))
        : undefined,
    };
  });
}

function main() {
  const dir = process.env.OUT_DIR || "out";
  const dimensions = parseDimensions(process.env.REVIEW_DIMENSIONS);
  const { verdict, body } = renderComment(readDimensions(dir, dimensions), {
    marker: process.env.REVIEW_MARKER,
    headSha: process.env.HEAD_SHA,
    repo: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID,
    serverUrl: process.env.GITHUB_SERVER_URL || "https://github.com",
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pr-review.md"), body);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `verdict=${verdict}\n`);
  console.log(`verdict=${verdict}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
