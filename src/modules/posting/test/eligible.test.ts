import { describe, expect, it } from "vitest";

import { JobCategory } from "@/constants/job-category";

import type { JD } from "@/types";

import { Posting } from "../posting";

import { CONFIG, type Config } from "@/config";

const strict: Config = {
  ...CONFIG,
  ai: { enabled: true, provider: "google", model: "test" },
  target: {
    ...CONFIG.target,
    countries: ["USA"],
    filter: { USA: { allow_citizenship_required: false, allow_no_sponsorship: false } },
  },
};

const baseJd = {
  sponsorship: null,
  qualifications: ["Bachelor's degree"],
  location: null,
  category: JobCategory.ENTRY_LEVEL,
  season: "None" as const,
};

function posting(jd: JD, role = "Junior Software Engineer") {
  return Posting.from({
    company: "Acme",
    role,
    link: "https://example.com/jobs/1",
    location: "Remote",
    jd,
  });
}

describe("Posting.isEligible", () => {
  it("rejects USA jobs that require citizenship", () => {
    const candidate = posting({
      ...baseJd,
      citizenship: true,
      countries: ["USA"],
      location: "Huntsville, AL",
    });

    expect(candidate.isEligible(strict)).toEqual([false, "citizenship is required"]);
    expect(candidate.evaluate(strict)).toEqual({
      action: "skip",
      kind: "ineligible",
      reason: "citizenship is required",
    });
  });

  it("only accepts Unsure as an explicitly selected country", () => {
    const candidate = posting({ ...baseJd, citizenship: null, countries: ["Unsure"] });
    expect(candidate.isEligible(strict)[0]).toBe(false);
    expect(
      candidate.isEligible({ ...strict, target: { ...strict.target, countries: [] } })[0]
    ).toBe(false);
    expect(
      candidate.isEligible({
        ...strict,
        target: { ...strict.target, countries: ["USA", "Unsure"] },
      })[0]
    ).toBe(true);
  });

  it("accepts a job when any of its countries is selected", () => {
    const abroad = { ...baseJd, citizenship: null };

    expect(posting({ ...abroad, countries: ["Canada", "USA"] }).isEligible(strict)[0]).toBe(true);
    expect(posting({ ...abroad, countries: ["Spain", "UK"] }).isEligible(strict)).toEqual([
      false,
      "Spain, UK are not in the allowed countries",
    ]);
  });

  it("applies only the rules of selected countries and needs one to pass", () => {
    const jd: JD = { ...baseJd, citizenship: true, countries: ["USA", "Canada"] };
    const both: Config = { ...strict, target: { ...strict.target, countries: ["USA", "Canada"] } };

    expect(posting(jd).isEligible(strict)).toEqual([false, "citizenship is required"]);
    expect(posting(jd).isEligible(both)).toEqual([true, null]);
  });

  it("uses all title rules from the supplied config for every decision", () => {
    const candidate = posting(
      { ...baseJd, citizenship: false, countries: ["USA"], qualifications: null },
      "Junior Robotics Engineer"
    );
    const target = {
      ...strict.target,
      keywords: ["robotics"],
      excludeKeywords: ["robotics"],
      priorityKeywords: [],
    };
    const excluded = { ...strict, target };
    const included = { ...strict, target: { ...target, priorityKeywords: ["robotics"] } };
    for (const config of [excluded, included, excluded]) {
      const expected = config === included;
      expect(candidate.isTarget(config)).toBe(expected);
      expect(candidate.shouldBatchAnalyze(config)).toBe(expected);
      expect(candidate.evaluate(config).action === "notify").toBe(expected);
      expect(candidate.needsQualifications(config)).toBe(expected);
    }
  });

  it("requires analysis before checking eligibility", () => {
    expect(() =>
      Posting.from({
        company: "Acme",
        role: "Engineer",
        link: "https://example.com/jobs/2",
        location: "Remote",
      }).isEligible()
    ).toThrow("Posting must be analyzed");
  });
});

describe("Posting.needsQualifications", () => {
  const eligible = {
    ...baseJd,
    qualifications: null,
    citizenship: null,
    countries: ["USA" as const],
    sponsorship: null,
  };

  it("asks for qualifications only when the screened job would be notified", () => {
    expect(posting(eligible).needsQualifications(strict)).toBe(true);
  });

  it("can turn off qualifications without changing eligibility", () => {
    const config: Config = {
      ...strict,
      ai: { enabled: true, model: "test", provider: "google", qualifications: false },
    };
    expect(posting(eligible).needsQualifications(config)).toBe(false);
    expect(posting(eligible).evaluate(config).action).toBe("notify");
    expect(posting(eligible, "").needsQualifications(config)).toBe(false);
  });

  it("skips qualifications that were already extracted", () => {
    expect(
      posting({ ...eligible, qualifications: ["TypeScript"] }).needsQualifications(strict)
    ).toBe(false);
  });

  it("skips jobs the title filter will not notify", () => {
    expect(posting(eligible, "Senior Software Engineer").needsQualifications(strict)).toBe(false);
  });

  it("skips jobs that fail the JD filter", () => {
    expect(
      posting({ ...eligible, category: JobCategory.SENIOR_LEVEL }).needsQualifications(strict)
    ).toBe(false);
  });
});
