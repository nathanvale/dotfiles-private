import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The public child-process proof below is primary; this static import keeps the
// executable guard visible to repository dead-code analysis as its owner.
import "./migration-freeze-check.ts";

type ProcessResult = {
	stdout: string;
	stderr: string;
	exit: number;
};

type CrosswalkRow = {
	old_path: string;
	destination: string;
	owner: string;
	new_path: string;
	state: string;
	source_commit: string;
};

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CHECK_SCRIPT = path.join(REPO_ROOT, "tooling", "migration-freeze-check.ts");
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const CROSSWALK_HEADER = "old_path\tdestination\towner\tnew_path\tstate\tsource_commit";

const fixtureRoots: string[] = [];

afterEach(() => {
	for (const root of fixtureRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function git(repoDir: string, args: readonly string[]): string {
	const result = Bun.spawnSync(["git", "-C", repoDir, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		const stderr = new TextDecoder().decode(result.stderr).trim();
		throw new Error(`git ${args.join(" ")} failed (${result.exitCode}): ${stderr}`);
	}
	return new TextDecoder().decode(result.stdout).trim();
}

function writeRepoFile(repoDir: string, relativePath: string, content: string): void {
	const fullPath = path.join(repoDir, relativePath);
	mkdirSync(path.dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content, "utf8");
}

function formatCrosswalk(rows: readonly CrosswalkRow[]): string {
	const lines = [
		CROSSWALK_HEADER,
		...rows.map((row) =>
			[row.old_path, row.destination, row.owner, row.new_path, row.state, row.source_commit].join("\t"),
		),
	];
	return `${lines.join("\n")}\n`;
}

function createFixtureRepo(files: Record<string, string>, crosswalkContent: string | null): {
	root: string;
	baseSha: string;
} {
	const root = mkdtempSync(path.join(tmpdir(), "migration-freeze-check-"));
	fixtureRoots.push(root);

	git(root, ["init", "-q", "-b", "main"]);
	git(root, ["config", "user.name", "Test User"]);
	git(root, ["config", "user.email", "test@example.com"]);
	git(root, ["config", "commit.gpgsign", "false"]);
	git(root, ["config", "core.hooksPath", "/dev/null"]);

	const pathsToStage: string[] = [];
	if (crosswalkContent !== null) {
		writeRepoFile(root, "migration/crosswalk.tsv", crosswalkContent);
		pathsToStage.push("migration/crosswalk.tsv");
	}
	for (const [relativePath, content] of Object.entries(files)) {
		writeRepoFile(root, relativePath, content);
		pathsToStage.push(relativePath);
	}
	git(root, ["add", "--", ...pathsToStage]);
	git(root, ["commit", "-q", "-m", "initial"]);

	return { root, baseSha: git(root, ["rev-parse", "HEAD"]) };
}

function commitPaths(repoDir: string, paths: readonly string[], message: string): string {
	git(repoDir, ["add", "-A", "--", ...paths]);
	git(repoDir, ["commit", "-q", "-m", message]);
	return git(repoDir, ["rev-parse", "HEAD"]);
}

async function runFreezeCheck(repoDir: string, args: readonly string[]): Promise<ProcessResult> {
	const child = Bun.spawn([process.execPath, CHECK_SCRIPT, ...args], {
		cwd: repoDir,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exit };
}

function stderrLines(stderr: string): string[] {
	return stderr.trim().split("\n").filter(Boolean);
}

describe("migration-freeze-check CLI", () => {
	test("editing a moved file exits 1 and names the path, new home, and edit-it-there", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/moved.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/moved.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo({ "docs/moved.md": "original content\n" }, crosswalk);

		writeRepoFile(root, "docs/moved.md", "edited content\n");
		commitPaths(root, ["docs/moved.md"], "edit moved file");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		expect(result.stdout).toBe("");
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/moved.md");
		expect(lines[0]).toContain("skills:docs/moved.md");
		expect(lines[0]).toContain("edit it there");
	});

	test("editing a planned or retired file exits 0", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/planned.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "",
				state: "planned",
				source_commit: "",
			},
			{
				old_path: "docs/retired.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "",
				state: "retired",
				source_commit: "",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/planned.md": "v1\n", "docs/retired.md": "old\n" },
			crosswalk,
		);

		writeRepoFile(root, "docs/planned.md", "v2\n");
		writeRepoFile(root, "docs/retired.md", "updated\n");
		commitPaths(root, ["docs/planned.md", "docs/retired.md"], "edit planned and retired");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("writing the exact tombstone (with or without one trailing newline) exits 0", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/with-nl.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/with-nl.md",
				state: "moved",
				source_commit: "abc1234",
			},
			{
				old_path: "docs/no-nl.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/no-nl.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/with-nl.md": "original\n", "docs/no-nl.md": "original\n" },
			crosswalk,
		);

		writeRepoFile(root, "docs/with-nl.md", "Moved to skills:docs/with-nl.md. This copy is frozen.\n");
		writeRepoFile(root, "docs/no-nl.md", "Moved to skills:docs/no-nl.md. This copy is frozen.");
		commitPaths(root, ["docs/with-nl.md", "docs/no-nl.md"], "write exact tombstones");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("rejects tombstone with extra trailing newline or leading whitespace", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/extra-nl.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/extra-nl.md",
				state: "moved",
				source_commit: "abc1234",
			},
			{
				old_path: "docs/leading-space.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/leading-space.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/extra-nl.md": "original\n", "docs/leading-space.md": "original\n" },
			crosswalk,
		);

		writeRepoFile(root, "docs/extra-nl.md", "Moved to skills:docs/extra-nl.md. This copy is frozen.\n\n");
		writeRepoFile(root, "docs/leading-space.md", " Moved to skills:docs/leading-space.md. This copy is frozen.\n");
		commitPaths(root, ["docs/extra-nl.md", "docs/leading-space.md"], "write sloppy tombstones");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(2);
		expect(result.stderr).toContain("docs/extra-nl.md");
		expect(result.stderr).toContain("docs/leading-space.md");
	});

	test("editing a file that is already a tombstone exits 1", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/frozen.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/frozen.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/frozen.md": "Moved to skills:docs/frozen.md. This copy is frozen.\n" },
			crosswalk,
		);

		writeRepoFile(root, "docs/frozen.md", "Moved to skills:docs/frozen.md. This copy is frozen.\nextra note\n");
		commitPaths(root, ["docs/frozen.md"], "edit tombstone");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/frozen.md");
		expect(lines[0]).toContain("skills:docs/frozen.md");
		expect(lines[0]).toContain("edit it there");
	});

	test("changing trailing newline on an already-tombstoned file exits 0", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/frozen.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/frozen.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/frozen.md": "Moved to skills:docs/frozen.md. This copy is frozen.\n" },
			crosswalk,
		);

		writeRepoFile(root, "docs/frozen.md", "Moved to skills:docs/frozen.md. This copy is frozen.");
		commitPaths(root, ["docs/frozen.md"], "strip trailing newline on tombstone");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("deleting a moved file exits 0", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/deleted.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/deleted.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/deleted.md": "Moved to skills:docs/deleted.md. This copy is frozen.\n" },
			crosswalk,
		);

		unlinkSync(path.join(root, "docs/deleted.md"));
		commitPaths(root, ["docs/deleted.md"], "delete moved file");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("renaming a moved file away exits 1", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/moved.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/moved.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo({ "docs/moved.md": "substantial body content for rename detection\n" }, crosswalk);

		git(root, ["mv", "docs/moved.md", "docs/relocated.md"]);
		git(root, ["commit", "-q", "-m", "rename moved file"]);

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/moved.md");
		expect(lines[0]).toContain("skills:docs/moved.md");
		expect(lines[0]).toContain("edit it there");
	});

	test("renaming another file onto a moved path exits 1 even with tombstone content", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/moved.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/moved.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root, baseSha } = createFixtureRepo(
			{ "docs/other.md": "Moved to skills:docs/moved.md. This copy is frozen.\n" },
			crosswalk,
		);

		git(root, ["mv", "docs/other.md", "docs/moved.md"]);
		git(root, ["commit", "-q", "-m", "rename onto moved path"]);

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/moved.md");
		expect(lines[0]).toContain("skills:docs/moved.md");
		expect(lines[0]).toContain("edit it there");
	});

	test("copying involving a moved path exits 1 on either side", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/moved.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/moved.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const body = "line 1\nline 2\nline 3\nline 4\nline 5\n";

		// Destination is a moved path.
		const ontoMoved = createFixtureRepo({ "docs/source.md": body }, crosswalk);
		writeRepoFile(ontoMoved.root, "docs/source.md", `${body}line 6\n`);
		writeRepoFile(ontoMoved.root, "docs/moved.md", body);
		commitPaths(ontoMoved.root, ["docs/source.md", "docs/moved.md"], "copy onto moved path");

		const ontoResult = await runFreezeCheck(ontoMoved.root, ["--base", ontoMoved.baseSha]);
		expect(ontoResult.exit).toBe(1);
		const ontoLines = stderrLines(ontoResult.stderr);
		expect(ontoLines).toHaveLength(1);
		expect(ontoLines[0]).toContain("docs/moved.md");
		expect(ontoLines[0]).toContain("skills:docs/moved.md");
		expect(ontoLines[0]).toContain("edit it there");

		// Source is a moved path (even when the moved path itself becomes a tombstone).
		const fromMoved = createFixtureRepo({ "docs/moved.md": body }, crosswalk);
		writeRepoFile(fromMoved.root, "docs/moved.md", "Moved to skills:docs/moved.md. This copy is frozen.\n");
		writeRepoFile(fromMoved.root, "docs/copied.md", body);
		commitPaths(fromMoved.root, ["docs/moved.md", "docs/copied.md"], "copy from moved path");

		const fromResult = await runFreezeCheck(fromMoved.root, ["--base", fromMoved.baseSha]);
		expect(fromResult.exit).toBe(1);
		const fromLines = stderrLines(fromResult.stderr);
		expect(fromLines).toHaveLength(1);
		expect(fromLines[0]).toContain("docs/moved.md");
		expect(fromLines[0]).toContain("skills:docs/moved.md");
		expect(fromLines[0]).toContain("edit it there");
	});

	test("copying an unchanged moved file to a new path exits 1", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/moved.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/moved.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const body = "line 1\nline 2\nline 3\nline 4\nline 5\n";
		const { root, baseSha } = createFixtureRepo({ "docs/moved.md": body }, crosswalk);

		writeRepoFile(root, "docs/copied.md", body);
		commitPaths(root, ["docs/copied.md"], "copy unchanged moved file");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		expect(result.stdout).toBe("");
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/moved.md");
		expect(lines[0]).toContain("skills:docs/moved.md");
		expect(lines[0]).toContain("edit it there");
		expect(lines[0]).toContain("copy");
	});

	test("crosswalk marking a path moved and writing its tombstone in the same range exits 0", async () => {
		const plannedCrosswalk = formatCrosswalk([
			{
				old_path: "docs/slice.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "",
				state: "planned",
				source_commit: "",
			},
		]);
		const { root, baseSha } = createFixtureRepo({ "docs/slice.md": "full original file\n" }, plannedCrosswalk);

		const movedCrosswalk = formatCrosswalk([
			{
				old_path: "docs/slice.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/slice.md",
				state: "moved",
				source_commit: baseSha,
			},
		]);
		writeRepoFile(root, "migration/crosswalk.tsv", movedCrosswalk);
		writeRepoFile(root, "docs/slice.md", "Moved to skills:docs/slice.md. This copy is frozen.\n");
		commitPaths(root, ["migration/crosswalk.tsv", "docs/slice.md"], "move slice and write tombstone");

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	test("reads crosswalk from the commit under test, not from the base commit or working tree", async () => {
		const plannedCrosswalk = formatCrosswalk([
			{
				old_path: "docs/slice.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "",
				state: "planned",
				source_commit: "",
			},
		]);
		const { root, baseSha } = createFixtureRepo({ "docs/slice.md": "original\n" }, plannedCrosswalk);

		const movedCrosswalk = formatCrosswalk([
			{
				old_path: "docs/slice.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/slice.md",
				state: "moved",
				source_commit: baseSha,
			},
		]);
		writeRepoFile(root, "migration/crosswalk.tsv", movedCrosswalk);
		writeRepoFile(root, "docs/slice.md", "not a tombstone\n");
		commitPaths(root, ["migration/crosswalk.tsv", "docs/slice.md"], "mark moved without tombstone");

		// Mutate the working tree back to planned to prove disk state is ignored.
		writeRepoFile(root, "migration/crosswalk.tsv", plannedCrosswalk);

		const result = await runFreezeCheck(root, ["--base", baseSha]);
		expect(result.exit).toBe(1);
		const lines = stderrLines(result.stderr);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("docs/slice.md");
		expect(lines[0]).toContain("skills:docs/slice.md");
		expect(lines[0]).toContain("edit it there");
	});

	test("supports the empty tree SHA as base", async () => {
		const crosswalk = formatCrosswalk([
			{
				old_path: "docs/frozen.md",
				destination: "skills",
				owner: "skills-coordinator",
				new_path: "skills:docs/frozen.md",
				state: "moved",
				source_commit: "abc1234",
			},
		]);
		const { root } = createFixtureRepo(
			{ "docs/frozen.md": "Moved to skills:docs/frozen.md. This copy is frozen.\n" },
			crosswalk,
		);

		const clean = await runFreezeCheck(root, ["--base", EMPTY_TREE_SHA]);
		expect(clean.exit).toBe(0);
		expect(clean.stderr).toBe("");

		writeRepoFile(root, "docs/frozen.md", "not frozen\n");
		commitPaths(root, ["docs/frozen.md"], "break tombstone");

		const dirty = await runFreezeCheck(root, ["--base", EMPTY_TREE_SHA]);
		expect(dirty.exit).toBe(1);
		expect(dirty.stderr).toContain("docs/frozen.md");
	});

	test("exits 2 on bad crosswalks: missing column, short row, unknown state, moved without new_path, or missing file", async () => {
		const badCases: Array<{ name: string; content: string | null }> = [
			{
				name: "missing header column",
				content: "old_path\tdestination\towner\tnew_path\tstate\ndocs/a.md\tskills\towner\t\tplanned\n",
			},
			{
				name: "row with missing column",
				content: `${CROSSWALK_HEADER}\ndocs/a.md\tskills\towner\t\tplanned\n`,
			},
			{
				name: "unknown state",
				content: `${CROSSWALK_HEADER}\ndocs/a.md\tskills\towner\tskills:docs/a.md\tmigrated\tabc1234\n`,
			},
			{
				name: "moved row without new_path",
				content: `${CROSSWALK_HEADER}\ndocs/a.md\tskills\towner\t\tmoved\tabc1234\n`,
			},
			{
				name: "duplicate old_path",
				content: [
					CROSSWALK_HEADER,
					"docs/a.md\tskills\towner\t\tplanned\t",
					"docs/a.md\tskills\towner\tskills:docs/a.md\tmoved\tabc1234",
				].join("\n"),
			},
			{
				name: "missing crosswalk in commit under test",
				content: null,
			},
		];

		for (const badCase of badCases) {
			const { root, baseSha } = createFixtureRepo({ "docs/a.md": "hello\n" }, badCase.content);
			const result = await runFreezeCheck(root, ["--base", baseSha]);
			expect(result.exit, badCase.name).toBe(2);
			expect(result.stderr.trim().length, badCase.name).toBeGreaterThan(0);
		}
	});

	test("exits 2 on usage errors", async () => {
		const crosswalk = formatCrosswalk([]);
		const { root } = createFixtureRepo({ "docs/a.md": "hello\n" }, crosswalk);

		const missingBase = await runFreezeCheck(root, []);
		expect(missingBase.exit).toBe(2);
		expect(missingBase.stderr.trim().length).toBeGreaterThan(0);

		const unknownFlag = await runFreezeCheck(root, ["--base", EMPTY_TREE_SHA, "--bogus"]);
		expect(unknownFlag.exit).toBe(2);
		expect(unknownFlag.stderr.trim().length).toBeGreaterThan(0);
	});
});
