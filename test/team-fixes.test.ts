import { describe, expect, test } from "bun:test";
import { headCoach, programActive } from "../src/v1/teamFixes";

describe("team fixes", () => {
	test("defunct programs keep their history but no current season", () => {
		expect(programActive("lindenwood", 2024)).toBe(true);
		expect(programActive("lindenwood", 2026)).toBe(false);
		expect(programActive("cabrini", 2027)).toBe(false);
		expect(programActive("cabrini-w", 2027)).toBe(false);
		expect(programActive("saint-rose", 2024)).toBe(true);
		expect(programActive("saint-rose-w", 2026)).toBe(false);
		expect(programActive("wells", 2023)).toBe(true);
		expect(programActive("wells", 2024)).toBe(false);
		expect(programActive("wells-w", 2024)).toBe(true);
		expect(programActive("keystone", 2025)).toBe(false);
		expect(programActive("keystone-w", 2023)).toBe(true);
		expect(programActive("salisbury", 2027)).toBe(true);
	});

	test("head coach changes apply from the season they start", () => {
		expect(headCoach("virginia", 2026, "Lars Tiffany")).toBe("Lars Tiffany");
		expect(headCoach("virginia", 2027, "Lars Tiffany")).toBe("Kevin Cassese");
		expect(headCoach("salisbury", 2027, "Jim Berkman")).toBe("Justin Axel");
		expect(headCoach("duke", 2027, "John Danowski")).toBe("John Danowski");
		expect(headCoach("duke", 2027, "")).toBeNull();
	});
});
