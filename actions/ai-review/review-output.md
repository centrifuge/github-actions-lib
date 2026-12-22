# Review output

Every review dimension writes its answer in this shape. A script reads the file and posts the comment; do not post any PR comments yourself.

Write one JSON object, and nothing else, to the file your prompt names:

```json
{
  "verdict": "CONCERN",
  "findings": [
    {
      "severity": "CONCERN",
      "title": "RedeemForm submits while the wallet is on another network",
      "effect": "The redeem is sent to the connected chain, where the vault does not exist, and the investor pays gas for a revert.",
      "trigger": "An investor opens the form on one network, switches the wallet and submits.",
      "where": {
        "file": "src/components/redeem/RedeemForm.tsx",
        "start_line": 40,
        "end_line": 52,
        "symbol": "RedeemForm.onSubmit"
      },
      "evidence": "const onSubmit = (values) => execute(vault.redeem(values.amount))",
      "fix": "Disable the submit while `chainId` differs from the vault's network, as `InvestForm` does.",
      "fix_code": ""
    }
  ],
  "not_reviewed": [
    "`execute` comes from a package outside this review's scope, so its error handling was not checked."
  ]
}
```

## Fields

- `verdict`: `PASS`, `CONCERN` or `BLOCK`, the worst severity among the findings (`PASS` when there is no `CONCERN` or `BLOCK`).
- `findings`: one entry per problem, `[]` when there is none. Report problems only: a note that something is fine is not a finding.
  - `severity`: `BLOCK`, `CONCERN` or `SUGGESTION`.
  - `title`: one sentence that names the code and says what is wrong.
  - `effect`: what goes wrong once this merges, for whom, from the code.
  - `trigger`: the input, call or state that makes it happen.
  - `where.file`: the repository path. `where.start_line` and `where.end_line`: the lines in the pull request's head, when you know them. `where.symbol`: the class, function, component or route, when there is one.
  - `evidence`: the code the finding rests on, quoted exactly from the file, at most about 15 lines. Empty when the finding is about something missing.
  - `fix`: what to change, in one to three sentences. `fix_code`: a code snippet for the fix, or empty.
- `not_reviewed`: one sentence per thing you could not check, and why. `[]` when nothing limited the review.

Write plain text in every field: no HTML, no Markdown headings, no tables. Inline code in backticks is fine. The script escapes HTML and `@` mentions.

## Severity

Severity follows from the effect, not from the rule that was broken:

- `BLOCK`: merging it opens a security hole, loses or corrupts data or funds, or breaks a deploy.
- `CONCERN`: a real defect, or a piece the repository requires in the same pull request (a test, a doc entry) is missing. Fix before merge.
- `SUGGESTION`: nothing breaks; the code would be clearer or safer with the change.

In doubt between two severities, choose the lower.
