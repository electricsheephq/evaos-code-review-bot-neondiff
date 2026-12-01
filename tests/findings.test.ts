import { describe, expect, it } from "vitest";
import { REVIEW_FINDINGS_JSON_SCHEMA } from "../src/findings-schema.js";
import { decideReviewEvent, demoteReviewComment, formatReviewComment, normalizeFindingsForReview, parseFindings, SEVERITY_DEMOTION_NOTE, suppressSameRunNearDuplicates } from "../src/findings.js";
import type { PublicConfidenceDisplayPolicy } from "../src/public-confidence.js";
import type { Finding, ReviewComment } from "../src/types.js";

describe("demoteReviewComment", () => {
  const original: ReviewComment = {
    path: "src/save.ts", line: 2, side: "RIGHT", severity: "P1", category: "data_loss",
    title: "Saved rows lost", confidence: 0.91, fingerprint: "original-fingerprint",
    body: "**P1: Saved rows lost**\n\nLater **P1: text stays.\n\nCategory: Data loss"
  };

  it.each(["P0", "P1"] as const)("rewrites only the leading %s prefix and preserves every other field", (severity) => {
    const input = { ...original, severity, body: original.body.replace(/^\*\*P1: /, `**${severity}: `) };
    const snapshot = { ...input };
    const result = demoteReviewComment(input, SEVERITY_DEMOTION_NOTE);
    expect(SEVERITY_DEMOTION_NOTE).toBe("a second check did not confirm it.");
    expect(result).toEqual({ ...input, severity: "P2", severityDemotedFrom: severity,
      severityDemotionReason: SEVERITY_DEMOTION_NOTE,
      body: `**P2: ${input.body.slice(6)}\n\n_Severity lowered from ${severity}: a second check did not confirm it._` });
    expect(result).not.toBe(input);
    expect(input).toEqual(snapshot);
  });

  it("fails closed for advisory comments and mismatched prefixes", () => {
    for (const severity of ["P2", "P3"] as const) {
      expect(demoteReviewComment({ ...original, severity }, SEVERITY_DEMOTION_NOTE)).toBeUndefined();
    }
    for (const body of ["No prefix", "**P0: Wrong severity**", " **P1: Leading space**"]) {
      expect(demoteReviewComment({ ...original, body }, SEVERITY_DEMOTION_NOTE)).toBeUndefined();
    }
  });
});

describe("finding normalization and review policy", () => {
  it("exports a canonical JSON schema matching the parseFindings envelope", () => {
    expect(REVIEW_FINDINGS_JSON_SCHEMA).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["findings"],
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["severity", "path", "line", "title", "body", "confidence"],
            properties: {
              severity: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
              path: { type: "string", minLength: 1 },
              line: { type: "integer", minimum: 1 },
              title: { type: "string", minLength: 1 },
              body: { type: "string", minLength: 1 },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              category: {
                type: "string",
                enum: [
                  "data_loss",
                  "auth",
                  "ci_build",
                  "unity_scene_prefab",
                  "security_boundary",
                  "migration",
                  "api_compatibility",
                  "release_regression",
                  "flaky_test_risk",
                  "proof_gap",
                  "runtime_correctness",
                  "dependency",
                  "docs_only",
                  "unknown"
                ]
              },
              why_this_matters: { type: "string", minLength: 1 }
            }
          }
        }
      }
    });
  });

  it("orders same-severity findings by confidence and caps the lowest-confidence first", () => {
    const findings: Finding[] = [
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "a.ts",
        line: 1,
        title: "Low confidence concern",
        body: "A concrete review comment.",
        confidence: 0.1
      },
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "a.ts",
        line: 1,
        title: "High confidence concern",
        body: "A concrete review comment.",
        confidence: 0.99
      }
    ];

    const result = normalizeFindingsForReview(findings, { maxInlineComments: 1 });

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.title).toBe("High confidence concern");
    expect(result.comments[0]?.confidence).toBe(0.99);
    expect(result.dropped).toEqual([
      expect.objectContaining({ title: "Low confidence concern", reason: "comment_cap_exceeded" })
    ]);
  });

  it("keeps cross-severity ordering independent of confidence", () => {
    const findings: Finding[] = [
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "a.ts",
        line: 1,
        title: "High confidence low severity",
        body: "A concrete review comment.",
        confidence: 0.99
      },
      {
        severity: "P1",
        category: "runtime_correctness",
        path: "a.ts",
        line: 1,
        title: "Low confidence high severity",
        body: "A concrete review comment.",
        confidence: 0.1
      }
    ];

    const result = normalizeFindingsForReview(findings);

    expect(result.comments[0]?.severity).toBe("P1");
    expect(result.comments[0]?.title).toBe("Low confidence high severity");
    expect(result.comments[1]?.severity).toBe("P2");
  });

  it("carries confidence metadata on review comments without rendering it in the body or title", () => {
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Regression concern",
        body: "A concrete review comment.",
        confidence: 0.73
      }
    ]);

    expect(result.comments[0]?.confidence).toBe(0.73);
    expect(result.comments[0]?.title).not.toContain("0.73");
    expect(result.comments[0]?.body).not.toContain("0.73");
  });

  it("keeps validated findings, caps aggressive inline comments, and sorts by severity", () => {
    const findings: Finding[] = Array.from({ length: 30 }, (_, index) => ({
      severity: index === 29 ? "P0" : index % 2 === 0 ? "P2" : "P3",
      category: index === 29 ? "data_loss" : "runtime_correctness",
      path: "a.ts",
      line: 1,
      title: `Finding ${index}`,
      body: "A concrete review comment.",
      confidence: 0.8
    }));

    const result = normalizeFindingsForReview(findings, { maxInlineComments: 25 });

    expect(result.comments).toHaveLength(25);
    expect(result.comments[0]?.severity).toBe("P0");
    expect(result.comments[0]?.category).toBe("data_loss");
    expect(result.comments[0]?.body).toContain("Category: Data loss");
    expect(result.dropped.filter((drop) => drop.reason === "comment_cap_exceeded")).toHaveLength(5);
  });

  it("keeps model confidence internal and strips confidence percentages from public inline comments by default", () => {
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Regression with 99% confidence",
        body: "Confidence: 99%. I am 0.99 confident this branch regresses review output.",
        confidence: 0.99
      }
    ]);

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.title).toBe("Regression with [confidence not calibrated]");
    expect(result.comments[0]?.body).toContain("Confidence: [confidence not calibrated].");
    expect(result.comments[0]?.body).toContain("I am [confidence not calibrated] this branch regresses review output.");
    expect(result.comments[0]?.title).not.toMatch(/\b\d+(?:\.\d+)?\s*%/);
    expect(result.comments[0]?.body).not.toMatch(/\b\d+(?:\.\d+)?\s*%/);
    expect(result.comments[0]?.body).not.toContain("0.99 confident");
  });

  it("preserves confidence text when public confidence display is calibrated and eligible", () => {
    const publicConfidencePolicy: PublicConfidenceDisplayPolicy = {
      mode: "calibrated",
      evidenceUrl: "https://github.com/electricsheephq/evaos-code-review-bot/actions/runs/123",
      datasetId: "confidence-calibration-v1",
      minLabeledFindings: 100,
      labeledFindings: 124,
      minP0P1Labels: 30,
      p0p1Labels: 31,
      minNegativeControlScenarios: 10,
      negativeControlScenarios: 10,
      minWilsonLowerBound: 0.95,
      wilsonLowerBound: 0.95
    };
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Regression with 99% confidence",
        body: "Confidence: 99%. I am 0.99 confident this branch regresses review output.",
        confidence: 0.99
      }
    ], { publicConfidencePolicy });

    expect(result.comments[0]?.title).toBe("Regression with 99% confidence");
    expect(result.comments[0]?.body).toContain("Confidence: 99%.");
    expect(result.comments[0]?.body).toContain("I am 0.99 confident this branch regresses review output.");
  });

  it("keeps sanitized review comment titles aligned with rendered body titles for batches", () => {
    const result = normalizeFindingsForReview([
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Regression with 99% confidence",
        body: "Confidence: 99%. This branch regresses review output.",
        confidence: 0.99
      },
      {
        severity: "P3",
        category: "proof_gap",
        path: "src/walkthrough.ts",
        line: 44,
        title: "Walkthrough has confidence95%",
        body: "The model was 0.95 confident in this finding.",
        confidence: 0.95
      }
    ]);

    expect(result.comments).toHaveLength(2);
    for (const comment of result.comments) {
      const renderedTitle = comment.body.match(/^\*\*(P\d): (.+)\*\*/)?.[2];

      expect(renderedTitle).toBe(comment.title);
      expect(comment.title).not.toMatch(/\b\d+(?:\.\d+)?\s*(?:%|percent)\b/i);
      expect(comment.body).not.toMatch(/\b\d+(?:\.\d+)?\s*(?:%|percent)\b/i);
    }
  });

  it("sanitizes confidence text from dropped findings before public summaries can reuse them", () => {
    const findings: Finding[] = [
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Kept finding",
        body: "A concrete review comment.",
        confidence: 0.8
      },
      {
        severity: "P3",
        category: "proof_gap",
        path: "src/reviewer.ts",
        line: 13,
        title: "Dropped with 99% confidence",
        body: "Confidence: 99%. This should be capped.",
        why_this_matters: "The model was 0.99 confident.",
        confidence: 0.99
      }
    ];

    const result = normalizeFindingsForReview(findings, { maxInlineComments: 1 });

    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]).toMatchObject({
      reason: "comment_cap_exceeded",
      title: "Dropped with [confidence not calibrated]"
    });
    expect(result.dropped[0]?.body).toBe("Confidence: [confidence not calibrated]. This should be capped.");
    expect(result.dropped[0]?.why_this_matters).toBe("The model was [confidence not calibrated].");
    expect(JSON.stringify(result.dropped)).not.toMatch(/\b\d+(?:\.\d+)?\s*(?:%|percent)\b/i);
    expect(JSON.stringify(result.dropped)).not.toContain("0.99 confident");
  });

  it("does not re-sanitize already-public review comment text", () => {
    const comment = formatReviewComment(
      {
        severity: "P2",
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        line: 12,
        title: "Regression with [confidence not calibrated]",
        body: "Confidence: [confidence not calibrated].",
        why_this_matters: "Confidence: [confidence not calibrated].",
        confidence: 0.99
      },
      undefined,
      { textAlreadySanitized: true }
    );

    expect(comment.match(/confidence not calibrated/g)).toHaveLength(3);
    expect(comment).not.toMatch(/confidence not calibrated confidence not calibrated/);
    expect(comment).not.toMatch(/\b\d+(?:\.\d+)?\s*%/);
  });

  it("renders only known severity labels in public review comment headers", () => {
    const comment = formatReviewComment({
      severity: "P1**\n\nraw severity injection" as Finding["severity"],
      category: "runtime_correctness",
      path: "src/reviewer.ts",
      line: 12,
      title: "Regression title",
      body: "A concrete review comment.",
      confidence: 0.99
    });

    expect(comment.startsWith("**P3: Regression title**")).toBe(true);
    expect(comment).not.toContain("raw severity injection");
  });

  it("drops any finding whose title or body contains secret-looking material", () => {
    const token = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "security_boundary",
        path: "a.ts",
        line: 1,
        title: "Leaked token",
        body: `The raw token ${token} should never be posted.`,
        confidence: 0.99
      }
    ]);

    expect(result.comments).toEqual([]);
    expect(result.dropped).toEqual([expect.objectContaining({ reason: "secret_detected" })]);
    expect(JSON.stringify(result.dropped)).not.toContain(token);
  });

  it("sanitizes confidence text from secret-dropped findings after redaction", () => {
    const token = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "security_boundary",
        path: "a.ts",
        line: 1,
        title: "Leaked token with 99% confidence",
        body: `Confidence: 99%. The raw token ${token} should never be posted.`,
        confidence: 0.99
      }
    ]);

    expect(result.comments).toEqual([]);
    expect(result.dropped).toEqual([expect.objectContaining({ reason: "secret_detected" })]);
    expect(JSON.stringify(result.dropped)).not.toContain(token);
    expect(JSON.stringify(result.dropped)).not.toContain("99%");
    expect(JSON.stringify(result.dropped)).toContain("confidence not calibrated");
  });

  it("drops findings that repeat hyphenated fixture tokens", () => {
    const fixtureToken = ["super", "secret", "token"].join("-");
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "security_boundary",
        path: "scripts/check-public-sensitive-content.js",
        line: 64,
        title: "Scanner self-trip",
        body: `The scanner repeats ${fixtureToken} in its own source.`,
        confidence: 0.9
      }
    ]);

    expect(result.comments).toEqual([]);
    expect(result.dropped).toEqual([expect.objectContaining({ reason: "secret_detected" })]);
    expect(JSON.stringify(result.dropped)).not.toContain(fixtureToken);
  });

  it("requests changes only for P0 or P1 findings in eligible regression categories", () => {
    expect(decideReviewEvent([{ severity: "P2", category: "data_loss", confidence: 0.9 }, { severity: "P3", category: "auth", confidence: 0.9 }])).toBe("COMMENT");
    expect(decideReviewEvent([{ severity: "P1", category: "proof_gap", confidence: 0.9 }])).toBe("COMMENT");
    expect(decideReviewEvent([{ severity: "P1", category: "docs_only", confidence: 0.9 }])).toBe("COMMENT");
    expect(decideReviewEvent([{ severity: "P1", category: "flaky_test_risk", confidence: 0.9 }])).toBe("REQUEST_CHANGES");
    expect(decideReviewEvent([{ severity: "P1", category: "dependency", confidence: 0.9 }])).toBe("REQUEST_CHANGES");
    expect(decideReviewEvent([{ severity: "P1", category: "unknown", confidence: 0.9 }])).toBe("REQUEST_CHANGES");
    expect(decideReviewEvent([{ severity: "P1", category: "data_loss", confidence: 0.9 }])).toBe("REQUEST_CHANGES");
    expect(decideReviewEvent([{ severity: "P0", category: "security_boundary", confidence: 0.9 }])).toBe("REQUEST_CHANGES");
  });

  it("demotes REQUEST_CHANGES only when confidence is below the category precision floor (#286 PR C)", () => {
    const belowFloor = [{ severity: "P1" as const, category: "data_loss" as const, confidence: 0.6 }];
    const atFloor = [{ severity: "P1" as const, category: "data_loss" as const, confidence: 0.9 }];
    // No floors ⇒ eligible as before.
    expect(decideReviewEvent(belowFloor)).toBe("REQUEST_CHANGES");
    // Confidence 0.6 < floor 0.9 ⇒ demoted to COMMENT (quieter-only). The finding still POSTS.
    expect(decideReviewEvent(belowFloor, undefined, { data_loss: 0.9 })).toBe("COMMENT");
    // Confidence 0.9 >= floor 0.9 ⇒ stays REQUEST_CHANGES (value is load-bearing, not mere presence).
    expect(decideReviewEvent(atFloor, undefined, { data_loss: 0.9 })).toBe("REQUEST_CHANGES");
    // A 0 floor never demotes.
    expect(decideReviewEvent(belowFloor, undefined, { data_loss: 0 })).toBe("REQUEST_CHANGES");
    // A different category's floor does not affect this finding.
    expect(decideReviewEvent(belowFloor, undefined, { auth: 0.99 })).toBe("REQUEST_CHANGES");
  });

  it("keeps a below-category-floor finding posting as a comment (quieter-only, never dropped) (#286 PR C)", () => {
    const result = normalizeFindingsForReview([
      { severity: "P1", category: "data_loss", path: "a.ts", line: 1, title: "Low-confidence data loss", body: "A concern.", confidence: 0.3 }
    ]);
    // The finding survives normalization as a posted comment; only its RC-eligibility is stripped.
    expect(result.comments).toHaveLength(1);
    expect(decideReviewEvent(result.comments, undefined, { data_loss: 0.9 })).toBe("COMMENT");
  });

  it("ignores unsupported optional model categories without dropping the finding", () => {
    const parsed = parseFindings({
      findings: [
        {
          severity: "P1",
          category: "correctness",
          path: "src/auth.ts",
          line: 1,
          title: "Session token regression",
          body: "The session token refresh path now returns stale credentials.",
          confidence: 0.8
        }
      ]
    });

    expect(parsed.dropped).toEqual([]);
    expect(parsed.findings).toEqual([
      expect.objectContaining({
        severity: "P1",
        path: "src/auth.ts",
        title: "Session token regression"
      })
    ]);

    const normalized = normalizeFindingsForReview(parsed.findings);
    expect(normalized.comments[0]).toMatchObject({ severity: "P1", category: "auth" });
    expect(decideReviewEvent(normalized.comments)).toBe("REQUEST_CHANGES");
  });

  it("treats model-supplied category as a hint, not the source of truth", () => {
    const result = normalizeFindingsForReview([
      {
        severity: "P0",
        category: "docs_only",
        path: "docs/operator-cli.md",
        line: 2,
        title: "Leaked private key in rollback docs",
        body: "The private key is pasted into the operator rollback instructions.",
        confidence: 0.98
      }
    ]);

    expect(result.comments[0]).toMatchObject({
      severity: "P0",
      category: "security_boundary"
    });
    expect(decideReviewEvent(result.comments)).toBe("REQUEST_CHANGES");
  });
});

describe("documentation findings keep their category in the posted text (#1301)", () => {
  it("posts an outside-diff documentation finding about tokens and sessions as Docs only", () => {
    const path = "docs/architecture/system-map.md";
    const result = normalizeFindingsForReview(
      [
        {
          severity: "P1",
          category: "docs_only",
          path,
          line: 40,
          title: "Token cap section contradicts the session budget",
          body: "The paragraph says the token cap applies per session, but the table lists it per conversation.",
          confidence: 0.9
        }
      ],
      { outsideDiffPaths: new Set([path]) }
    );

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]).toMatchObject({ category: "docs_only" });
    expect(result.comments[0].body).toContain("Category: Docs only");
    expect(result.comments[0].body).not.toContain("Category: Auth");
    expect(decideReviewEvent(result.comments)).toBe("COMMENT");
  });

  it("still posts the same prose on a code path as Auth and keeps it REQUEST_CHANGES-eligible", () => {
    const result = normalizeFindingsForReview([
      {
        severity: "P1",
        category: "docs_only",
        path: "src/session-store.ts",
        line: 12,
        title: "Token cap applies per session instead of per conversation",
        body: "The session store resets the token cap on every session, so long conversations exceed it.",
        confidence: 0.9
      }
    ]);

    expect(result.comments[0]).toMatchObject({ category: "auth" });
    expect(result.comments[0].body).toContain("Category: Auth");
    expect(decideReviewEvent(result.comments)).toBe("REQUEST_CHANGES");
  });
});

describe("same-run near-duplicate suppression (#281)", () => {
  function base(overrides: Partial<Finding> & Pick<Finding, "path" | "line" | "title">): Finding {
    return {
      severity: "P1",
      category: "runtime_correctness",
      body: "A concrete review comment.",
      confidence: 0.8,
      ...overrides
    };
  }

  it("drops a near-duplicate on an adjacent line and keeps the higher-confidence member", () => {
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Rollback clobbers fresh state", confidence: 0.95 }),
      base({ path: "src/save.ts", line: 44, title: "rollback clobbers fresh state!", confidence: 0.6 })
    ];

    const kept = suppressSameRunNearDuplicates(findings);

    expect(kept.kept).toHaveLength(1);
    expect(kept.kept[0]?.confidence).toBe(0.95);
    // The pure helper returns the raw dropped finding; the caller attaches the reason (see the
    // cap-interaction test for the reason on the normalizeFindingsForReview dropped[] output).
    expect(kept.dropped).toEqual([expect.objectContaining({ line: 44, confidence: 0.6 })]);
  });

  it("keeps both when the line delta exceeds the window", () => {
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 10, title: "Rollback clobbers fresh state" }),
      base({ path: "src/save.ts", line: 40, title: "Rollback clobbers fresh state" })
    ];

    const kept = suppressSameRunNearDuplicates(findings);

    expect(kept.kept).toHaveLength(2);
    expect(kept.dropped).toEqual([]);
  });

  it("keeps both when categories differ on adjacent lines", () => {
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Rollback clobbers fresh state", category: "runtime_correctness" }),
      base({ path: "src/save.ts", line: 43, title: "Rollback clobbers fresh state", category: "data_loss" })
    ];

    const kept = suppressSameRunNearDuplicates(findings);

    expect(kept.kept).toHaveLength(2);
    expect(kept.dropped).toEqual([]);
  });

  it("keeps both when the same title appears on different paths", () => {
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Rollback clobbers fresh state" }),
      base({ path: "src/load.ts", line: 42, title: "Rollback clobbers fresh state" })
    ];

    const kept = suppressSameRunNearDuplicates(findings);

    expect(kept.kept).toHaveLength(2);
    expect(kept.dropped).toEqual([]);
  });

  it("treats a normalized-title prefix as a duplicate but not a short prefix under 12 chars", () => {
    const prefixDup: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Race in save path" }),
      base({ path: "src/save.ts", line: 43, title: "Race in save path corrupts state on retry" })
    ];
    const shortPrefix: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Bad flag" }),
      base({ path: "src/save.ts", line: 43, title: "Bad flag breaks retry accounting entirely" })
    ];

    expect(suppressSameRunNearDuplicates(prefixDup).kept).toHaveLength(1);
    expect(suppressSameRunNearDuplicates(shortPrefix).kept).toHaveLength(2);
  });

  it("runs before the cap so a freed slot lets the distinct pair post (cap interaction)", () => {
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Rollback clobbers fresh state", confidence: 0.95 }),
      base({ path: "src/save.ts", line: 43, title: "rollback clobbers fresh state", confidence: 0.6 }),
      base({ path: "src/load.ts", line: 5, title: "Distinct unrelated concern", confidence: 0.9 })
    ];

    const result = normalizeFindingsForReview(findings, { maxInlineComments: 2 });

    expect(result.comments).toHaveLength(2);
    const titles = result.comments.map((comment) => comment.title);
    expect(titles).toContain("Rollback clobbers fresh state");
    expect(titles).toContain("Distinct unrelated concern");
    expect(result.dropped).toEqual([
      expect.objectContaining({ line: 43, reason: "same_run_near_duplicate" })
    ]);
  });

  it("redacts a secret-containing dropped duplicate that reaches dropped[]", () => {
    const token = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
    const findings: Finding[] = [
      base({ path: "src/save.ts", line: 42, title: "Rollback clobbers fresh state", confidence: 0.95 }),
      base({
        path: "src/save.ts",
        line: 43,
        title: "Rollback clobbers fresh state",
        body: `Duplicate concern; raw token ${token} leaked here.`,
        confidence: 0.6
      })
    ];

    const result = normalizeFindingsForReview(findings);

    // A duplicate whose body contains a secret is dropped by the secret filter first (never reaches
    // dedup). Asserting the explicit secret_detected reason makes that ordering invariant loud: if
    // the pipeline were ever reordered so dedup ran first, the reason would flip to
    // same_run_near_duplicate and this test would fail instead of silently passing.
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.title).toBe("Rollback clobbers fresh state");
    expect(result.dropped).toEqual([expect.objectContaining({ line: 43, reason: "secret_detected" })]);
    expect(JSON.stringify(result.dropped)).not.toContain(token);
  });
});
