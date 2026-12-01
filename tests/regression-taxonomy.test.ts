import { describe, expect, it } from "vitest";
import { inferRegressionCategory, normalizeFindingCategory } from "../src/regression-taxonomy.js";
import type { Finding } from "../src/types.js";

describe("regression taxonomy", () => {
  it("keeps rollback notes in release-regression unless data/state loss is present", () => {
    expect(inferRegressionCategory(finding("docs/releases/v0.4.0.md", "Add rollback note", "Document the release rollback note."))).toBe(
      "release_regression"
    );
    expect(inferRegressionCategory(finding("src/save.ts", "Rollback clobbers save state", "Rollback can overwrite save data."))).toBe(
      "data_loss"
    );
  });

  it("keeps auth and security boundary categories distinct", () => {
    expect(inferRegressionCategory(finding("src/auth.ts", "Token refresh fails", "The session token is never refreshed."))).toBe("auth");
    expect(inferRegressionCategory(finding("src/config.ts", "Leaked private key", "The private key is copied into logs."))).toBe(
      "security_boundary"
    );
    expect(inferRegressionCategory(finding("src/auth.ts", "Leaked access token", "The handler writes an access token into audit logs."))).toBe(
      "security_boundary"
    );
  });
});

describe("normalizeFindingCategory precedence (#280)", () => {
  it("keeps a validated model category even when incidental keywords would infer another", () => {
    // Before #280 the inference chain ran first and 'token' reclassified this to auth.
    const result = normalizeFindingCategory(
      full({
        category: "runtime_correctness",
        path: "src/reviewer.ts",
        title: "Stale token cache",
        body: "The handler reuses a stale token and returns wrong output."
      })
    );

    expect(result).toBe("runtime_correctness");
  });

  it("does not de-escalate: keeps an RC-eligible model category over a docs-only inference", () => {
    // model data_loss (eligible) with docs-only path/text; inferred docs_only is INELIGIBLE, so the
    // escalate-only override does not fire and the model category is preserved. The fixture text
    // deliberately avoids every prose-category needle so inference genuinely resolves docs_only —
    // asserted below so the fixture cannot rot back into a trivially-passing case.
    const docsOnlyFinding = full({
      category: "data_loss",
      path: "docs/runbook.md",
      title: "Runbook restore section is unclear",
      body: "The runbook paragraph describing the restore workflow is confusing and needs a rewrite."
    });

    expect(inferRegressionCategory(docsOnlyFinding)).toBe("docs_only");
    expect(normalizeFindingCategory(docsOnlyFinding)).toBe("data_loss");
  });

  it("escalates across the eligibility boundary: RC-ineligible model, RC-eligible inference wins", () => {
    // model docs_only (ineligible) but the body infers security_boundary (eligible) — the safety
    // net escalates so a mislabeled security finding still blocks. Mirrors the main-test semantics.
    const result = normalizeFindingCategory(
      full({
        category: "docs_only",
        path: "docs/operator-cli.md",
        title: "Leaked private key in rollback docs",
        body: "The private key is pasted into the operator rollback instructions."
      })
    );

    expect(result).toBe("security_boundary");
  });

  it("treats a model category of unknown as absent and falls back to inference", () => {
    const result = normalizeFindingCategory(
      full({
        category: "unknown",
        path: "src/auth.ts",
        title: "Session token regression",
        body: "The session token refresh returns stale credentials."
      })
    );

    expect(result).toBe("auth");
  });

  it("falls back to inference when the model category is absent", () => {
    const result = normalizeFindingCategory(
      full({
        path: "src/auth.ts",
        title: "Session token regression",
        body: "The session token refresh returns stale credentials."
      })
    );

    expect(result).toBe("auth");
  });
});

describe("documentation paths do not escalate on prose (#1301)", () => {
  // lcm-x#3146: four documentation findings on docs/architecture/system-map.md, all labelled
  // docs_only by the model, were posted as Auth / API compatibility because prose about a token
  // cap, sessions or an API matched the inference needles.
  const tokenProse = {
    title: "Token cap section contradicts the session budget",
    body: "The paragraph says the token cap applies per session, but the table above lists it per conversation."
  };

  it("keeps docs_only on a .md file whose prose mentions a token and a session", () => {
    const docsFinding = full({ category: "docs_only", path: "docs/architecture/system-map.md", ...tokenProse });
    // The fixture must really infer an RC-eligible category, or this test passes trivially.
    expect(inferRegressionCategory(docsFinding)).toBe("auth");
    expect(normalizeFindingCategory(docsFinding)).toBe("docs_only");
  });

  it("keeps docs_only on a .mdx file whose prose mentions an API", () => {
    const docsFinding = full({
      category: "docs_only",
      path: "site/pages/integrations.MDX",
      title: "API table lists a removed endpoint",
      body: "The API reference table still lists the v1 endpoint that this change removed from the docs."
    });
    expect(inferRegressionCategory(docsFinding)).toBe("api_compatibility");
    expect(normalizeFindingCategory(docsFinding)).toBe("docs_only");
  });

  it("still escalates the same prose on a code path, as #280 designed", () => {
    expect(normalizeFindingCategory(full({ category: "docs_only", path: "src/session-store.ts", ...tokenProse }))).toBe("auth");
    // A code file under a docs/ directory is code, not documentation.
    expect(normalizeFindingCategory(full({ category: "docs_only", path: "src/docs/session-cache.ts", ...tokenProse }))).toBe("auth");
  });

  it("still escalates a secret leaked into a documentation file, even when data-loss words come first", () => {
    const leaked = full({
      category: "docs_only",
      path: "docs/restore.md",
      title: "Restore guide pastes the private key",
      body: "The restore guide pastes the private key into the step that will overwrite the backup."
    });
    // First-match inference stops at data_loss; the documentation rule tests the secret needles directly.
    expect(inferRegressionCategory(leaked)).toBe("data_loss");
    expect(normalizeFindingCategory(leaked)).toBe("security_boundary");
  });

  it("keeps ordinary token, session and password documentation prose in docs_only (review of #1302)", () => {
    // Sentences from the #1302 reviews: a word list that tried to catch leaked tokens in documentation
    // escalated each of these, so documentation escalation stays limited to the security needles.
    const prose = [
      ["Token budget is wrong", "The published token budget contradicts the configuration."],
      ["Token counts are estimates", "The table shows estimated rather than actual token counts."],
      ["Session claim is stale", "The guide claims the API exposes remaining tokens per session."],
      ["Status code mismatch", "The reference says requests without a valid token return 403, but the handler returns 401."],
      ["Token lifetime mismatch", "The guide says a valid session token lasts 24 hours; the config sets 12."],
      ["Budget wording", "Input tokens leak into the summary budget according to this section."],
      ["Password policy mismatch", "The actual password policy requires 8 characters."]
    ];
    for (const [title, body] of prose) {
      expect(normalizeFindingCategory(full({ category: "docs_only", path: "docs/reference.md", title, body }))).toBe("docs_only");
    }
    // Main relabelled the first five through bare "token"/"session" inference, so this pins #1301.
    expect(inferRegressionCategory(full({ category: "docs_only", path: "docs/reference.md", title: prose[3][0], body: prose[3][1] }))).toBe("auth");
  });

  it("ignores a security word that appears only in the documentation file name", () => {
    expect(
      normalizeFindingCategory(
        full({
          category: "docs_only",
          path: "docs/credential-rotation.md",
          title: "Token lifetime note is out of date",
          body: "The note about session token lifetime still says 24 hours."
        })
      )
    ).toBe("docs_only");
  });

  it("keeps another RC-ineligible model category on a documentation file", () => {
    expect(
      normalizeFindingCategory(
        full({
          category: "proof_gap",
          path: "README.md",
          title: "Release checklist lacks a login smoke",
          body: "The release checklist does not ask for a login smoke before deploy."
        })
      )
    ).toBe("proof_gap");
  });
});

function finding(path: string, title: string, body: string) {
  return { path, title, body };
}

function full(overrides: Partial<Finding> & Pick<Finding, "path" | "title" | "body">): Finding {
  return {
    severity: "P1",
    line: 1,
    confidence: 0.8,
    ...overrides
  };
}
