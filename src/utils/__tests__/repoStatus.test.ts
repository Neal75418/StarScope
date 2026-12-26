import { describe, it, expect } from "vitest";
import { isHotRepo, isStaleRepo } from "../repoStatus";
import type { RepoWithSignals } from "../../api/client";

function makeRepo(overrides: Partial<RepoWithSignals> = {}): RepoWithSignals {
  return {
    id: 1,
    owner: "test",
    name: "repo",
    full_name: "test/repo",
    url: "https://github.com/test/repo",
    description: null,
    github_id: null,
    language: null,
    added_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
    stars: 100,
    forks: 10,
    stars_delta_1d: null,
    stars_delta_7d: null,
    stars_delta_30d: null,
    velocity: null,
    acceleration: null,
    trend: null,
    forks_delta_7d: null,
    forks_delta_30d: null,
    issues_delta_7d: null,
    issues_delta_30d: null,
    last_fetched: new Date().toISOString(),
    category_ids: [],
    ...overrides,
  };
}

describe("isHotRepo", () => {
  it("returns true when velocity > 50", () => {
    expect(isHotRepo(makeRepo({ velocity: 51 }))).toBe(true);
  });

  it("returns false when velocity <= 50", () => {
    expect(isHotRepo(makeRepo({ velocity: 50 }))).toBe(false);
  });

  it("returns false when velocity is null", () => {
    expect(isHotRepo(makeRepo({ velocity: null }))).toBe(false);
  });
});

describe("isStaleRepo", () => {
  it("returns true when last_fetched is null", () => {
    expect(isStaleRepo(makeRepo({ last_fetched: null }))).toBe(true);
  });

  it("returns true when last_fetched > 30 days ago", () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    expect(isStaleRepo(makeRepo({ last_fetched: old }))).toBe(true);
  });

  it("returns false when last_fetched < 30 days ago", () => {
    const recent = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    expect(isStaleRepo(makeRepo({ last_fetched: recent }))).toBe(false);
  });
});
