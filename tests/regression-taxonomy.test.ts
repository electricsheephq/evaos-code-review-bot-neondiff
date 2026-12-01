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

  it("still escalates a documentation finding that reports an exposed token without a security needle", () => {
    // Review of #1302: "live GitHub token" matches no security needle, but the finding reports an exposure.
    const exposed = full({
      category: "docs_only",
      path: "README.md",
      title: "README publishes a live GitHub token",
      body: "Anyone who reads the example can use the token to push to the repository."
    });
    expect(normalizeFindingCategory(exposed)).toBe("security_boundary");
    // The benign token-budget prose above has the noun but no exposure word, so it stays docs_only.
    expect(normalizeFindingCategory(full({ category: "docs_only", path: "docs/architecture/system-map.md", ...tokenProse }))).toBe("docs_only");
  });

  it("escalates live or real secrets in documentation, and ignores an exposure word far from a token", () => {
    const docs = (title: string, body: string) => normalizeFindingCategory(full({ category: "docs_only", path: "docs/setup.md", title, body }));
    expect(docs("README includes a live bearer token", "The quick-start block carries the bearer value.")).toBe("security_boundary");
    expect(docs("Setup guide commits real database credentials", "The example connection string is the production one.")).toBe("security_boundary");
    expect(docs("Guide pastes the admin password", "Step 3 shows the value in plain text.")).toBe("security_boundary");
    // Real release-note prose (v0.27.0-rc3): LLM tokens in one sentence, "production exposure" in another.
    expect(
      docs(
        "Fleet-proven defaults claim contradicts the upgrade table",
        "This says every new default except the 24,000-token leaf input has run on all managed profiles for weeks. The current wording overstates production exposure for release-candidate behavior."
      )
    ).toBe("docs_only");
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
