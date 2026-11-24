import path from "node:path";

const DEFAULT_CROSSWALK_PATH = "migration/crosswalk.tsv";
const REQUIRED_COLUMNS = [
	"old_path",
	"destination",
	"owner",
	"new_path",
	"state",
	"source_commit",
] as const;
const VALID_STATES = new Set<string>(["planned", "moved", "retired"]);
const REGULAR_FILE_MODES = new Set<string>(["100644", "100755"]);
const USAGE =
	"usage: bun tooling/migration-freeze-check.ts --base <rev> [--head <rev>] [--crosswalk <path>] [--repo-root <path>]\n";

type CliOptions = {
	base: string;
	head: string;
	crosswalk: string;
	repoRoot: string;
};

type ParsedCli = { kind: "help" } | { kind: "run"; options: CliOptions };

type DiffEntry =
	| { kind: "single"; status: string; filePath: string }
	| { kind: "pair"; status: "R" | "C"; oldPath: string; newPath: string };

class OperationalError extends Error {}

function readOptionValue(argv: readonly string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.length === 0 || value.startsWith("--")) {
		throw new OperationalError(`${flag} requires a value`);
	}
	return value;
}

function parseArgs(argv: readonly string[]): ParsedCli {
	let base: string | undefined;
	let head = "HEAD";
	let crosswalk = DEFAULT_CROSSWALK_PATH;
	let repoRoot = process.cwd();

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") return { kind: "help" };
		if (arg === "--base") {
			base = readOptionValue(argv, index, "--base");
			index += 1;
			continue;
		}
		if (arg === "--head") {
			head = readOptionValue(argv, index, "--head");
			index += 1;
			continue;
		}
		if (arg === "--crosswalk") {
			crosswalk = readOptionValue(argv, index, "--crosswalk");
			index += 1;
			continue;
		}
		if (arg === "--repo-root") {
			repoRoot = path.resolve(readOptionValue(argv, index, "--repo-root"));
			index += 1;
			continue;
		}
		throw new OperationalError(`unknown argument: ${arg}`);
	}

	if (base === undefined) {
		throw new OperationalError("--base is required");
	}
	return { kind: "run", options: { base, head, crosswalk, repoRoot } };
}

function runGit(repoRoot: string, args: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
	const result = Bun.spawnSync(["git", "-C", repoRoot, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: result.exitCode,
		stdout: new TextDecoder().decode(result.stdout),
		stderr: new TextDecoder().decode(result.stderr),
	};
}

function gitStdout(repoRoot: string, args: readonly string[], label: string): string {
	const result = runGit(repoRoot, args);
	if (result.exitCode !== 0) {
		const detail = result.stderr.trim() || `exit ${result.exitCode}`;
		throw new OperationalError(`${label}: ${detail}`);
	}
	return result.stdout;
}

function resolveComparisonCommits(repoRoot: string, base: string, head: string): {
	effectiveBase: string;
	resolvedHead: string;
} {
	const headType = gitStdout(repoRoot, ["cat-file", "-t", head], `invalid --head "${head}"`).trim();
	if (headType !== "commit") {
		throw new OperationalError(`--head "${head}" must resolve to a commit (got ${headType})`);
	}
	const resolvedHead = gitStdout(repoRoot, ["rev-parse", "--verify", `${head}^{commit}`], `invalid --head "${head}"`).trim();

	const baseType = gitStdout(repoRoot, ["cat-file", "-t", base], `invalid --base "${base}"`).trim();
	if (baseType === "tree") {
		const resolvedTree = gitStdout(repoRoot, ["rev-parse", "--verify", `${base}^{tree}`], `invalid --base "${base}"`).trim();
		return { effectiveBase: resolvedTree, resolvedHead };
	}
	if (baseType === "commit") {
		const mergeBase = gitStdout(repoRoot, ["merge-base", base, resolvedHead], `cannot find merge-base for ${base} and ${head}`).trim();
		return { effectiveBase: mergeBase, resolvedHead };
	}
	throw new OperationalError(`--base "${base}" must resolve to a commit or tree (got ${baseType})`);
}

type CrosswalkColumns = {
	expectedWidth: number;
	oldPathIdx: number;
	newPathIdx: number;
	stateIdx: number;
};

type ParsedCrosswalkRow = {
	oldPath: string;
	newPath: string;
	state: string;
};

function parseHeaderColumns(headerLine: string): CrosswalkColumns {
	const headers = headerLine.split("\t");
	const columnIndex = new Map<string, number>();
	for (const [index, name] of headers.entries()) {
		if (columnIndex.has(name)) {
			throw new OperationalError(`bad crosswalk: duplicate column "${name}"`);
		}
		columnIndex.set(name, index);
	}
	for (const required of REQUIRED_COLUMNS) {
		if (!columnIndex.has(required)) {
			throw new OperationalError(`bad crosswalk: missing required column "${required}"`);
		}
	}
	return {
		expectedWidth: headers.length,
		oldPathIdx: columnIndex.get("old_path") as number,
		newPathIdx: columnIndex.get("new_path") as number,
		stateIdx: columnIndex.get("state") as number,
	};
}

function stripTrailingNewline(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function parseCrosswalkRow(line: string, lineNumber: number, columns: CrosswalkColumns): ParsedCrosswalkRow {
	const fields = line.split("\t");
	if (fields.length !== columns.expectedWidth) {
		throw new OperationalError(
			`bad crosswalk: line ${lineNumber} has ${fields.length} column(s), expected ${columns.expectedWidth}`,
		);
	}
	const oldPath = fields[columns.oldPathIdx] ?? "";
	const newPath = fields[columns.newPathIdx] ?? "";
	const state = fields[columns.stateIdx] ?? "";
	if (oldPath.length === 0) {
		throw new OperationalError(`bad crosswalk: line ${lineNumber} has an empty old_path`);
	}
	if (!VALID_STATES.has(state)) {
		throw new OperationalError(`bad crosswalk: line ${lineNumber} has unknown state "${state}"`);
	}
	if (state === "moved" && newPath.length === 0) {
		throw new OperationalError(`bad crosswalk: line ${lineNumber} is moved but has an empty new_path`);
	}
	return { oldPath, newPath, state };
}

function parseCrosswalk(tsvText: string): Map<string, string> {
	const body = stripTrailingNewline(tsvText);
	if (body.length === 0) {
		throw new OperationalError("bad crosswalk: file is empty");
	}
	const lines = body.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
	const headerLine = lines[0];
	if (headerLine === undefined) {
		throw new OperationalError("bad crosswalk: missing header");
	}
	const columns = parseHeaderColumns(headerLine);

	const seenOldPaths = new Set<string>();
	const moved = new Map<string, string>();

	for (let index = 1; index < lines.length; index += 1) {
		const row = parseCrosswalkRow(lines[index] ?? "", index + 1, columns);
		if (seenOldPaths.has(row.oldPath)) {
			throw new OperationalError(`bad crosswalk: duplicate old_path "${row.oldPath}" on line ${index + 1}`);
		}
		seenOldPaths.add(row.oldPath);
		if (row.state === "moved") {
			moved.set(row.oldPath, row.newPath);
		}
	}

	return moved;
}

function parseNameStatus(rawOutput: string): DiffEntry[] {
	if (rawOutput.length === 0) return [];
	const tokens = rawOutput.split("\0");
	if (tokens[tokens.length - 1] === "") tokens.pop();

	const entries: DiffEntry[] = [];
	for (let index = 0; index < tokens.length; ) {
		const status = tokens[index];
		if (status === undefined || status.length === 0) {
			throw new OperationalError("unexpected empty status in git diff output");
		}
		if (status.startsWith("R") || status.startsWith("C")) {
			const oldPath = tokens[index + 1];
			const newPath = tokens[index + 2];
			if (oldPath === undefined || newPath === undefined) {
				throw new OperationalError(`incomplete rename/copy record in git diff output for "${status}"`);
			}
			entries.push({ kind: "pair", status: status[0] as "R" | "C", oldPath, newPath });
			index += 3;
			continue;
		}
		const filePath = tokens[index + 1];
		if (filePath === undefined) {
			throw new OperationalError(`incomplete change record in git diff output for "${status}"`);
		}
		entries.push({ kind: "single", status, filePath });
		index += 2;
	}
	return entries;
}

function isRegularFileAt(repoRoot: string, rev: string, filePath: string): boolean {
	const output = gitStdout(repoRoot, ["ls-tree", "-z", rev, "--", filePath], `failed to inspect tree entry ${rev}:${filePath}`);
	if (output.length === 0) return false;
	const mode = output.split(" ", 1)[0] ?? "";
	return REGULAR_FILE_MODES.has(mode);
}

function matchesExactTombstone(content: string, newPath: string): boolean {
	const expected = `Moved to ${newPath}. This copy is frozen.`;
	return stripTrailingNewline(content) === expected;
}

function evaluatePairEntry(entry: Extract<DiffEntry, { kind: "pair" }>, moved: ReadonlyMap<string, string>): string[] {
	const action = entry.status === "R" ? "rename" : "copy";
	const refusals: string[] = [];
	for (const candidate of new Set([entry.oldPath, entry.newPath])) {
		const newHome = moved.get(candidate);
		if (newHome !== undefined) {
			refusals.push(`${candidate}: moved to ${newHome}; edit it there (cannot ${action} a moved path)`);
		}
	}
	return refusals;
}

function evaluateSingleEntry(
	repoRoot: string,
	effectiveBase: string,
	resolvedHead: string,
	entry: Extract<DiffEntry, { kind: "single" }>,
	moved: ReadonlyMap<string, string>,
): string | null {
	if (entry.status === "D") return null;
	const newHome = moved.get(entry.filePath);
	if (newHome === undefined) return null;

	const isRegularAtHead = isRegularFileAt(repoRoot, resolvedHead, entry.filePath);
	const headContent = isRegularAtHead
		? gitStdout(repoRoot, ["show", `${resolvedHead}:${entry.filePath}`], `failed to read ${resolvedHead}:${entry.filePath}`)
		: null;

	if (headContent === null || !matchesExactTombstone(headContent, newHome)) {
		return `${entry.filePath}: moved to ${newHome}; edit it there (only its tombstone line may be written here)`;
	}

	if (entry.status === "M" || entry.status === "T") {
		const isRegularAtBase = isRegularFileAt(repoRoot, effectiveBase, entry.filePath);
		if (isRegularAtBase) {
			const baseContent = gitStdout(
				repoRoot,
				["show", `${effectiveBase}:${entry.filePath}`],
				`failed to read ${effectiveBase}:${entry.filePath}`,
			);
			if (matchesExactTombstone(baseContent, newHome)) {
				return `${entry.filePath}: moved to ${newHome}; edit it there (already frozen as a tombstone)`;
			}
		}
	}

	return null;
}

function runFreezeCheck(options: CliOptions): string[] {
	const { effectiveBase, resolvedHead } = resolveComparisonCommits(options.repoRoot, options.base, options.head);
	const crosswalkText = gitStdout(
		options.repoRoot,
		["show", `${resolvedHead}:${options.crosswalk}`],
		`failed to read crosswalk "${options.crosswalk}" from ${options.head}`,
	);
	const moved = parseCrosswalk(crosswalkText);
	const rawDiff = gitStdout(
		options.repoRoot,
		["diff", "--name-status", "-z", "-M", "-C", effectiveBase, resolvedHead],
		`failed to diff ${effectiveBase}..${resolvedHead}`,
	);
	const diffEntries = parseNameStatus(rawDiff);

	const refusals: string[] = [];
	for (const entry of diffEntries) {
		if (entry.kind === "pair") {
			refusals.push(...evaluatePairEntry(entry, moved));
			continue;
		}
		const refusal = evaluateSingleEntry(options.repoRoot, effectiveBase, resolvedHead, entry, moved);
		if (refusal !== null) refusals.push(refusal);
	}
	return [...new Set(refusals)].sort();
}

if (import.meta.main) {
	try {
		const parsed = parseArgs(process.argv.slice(2));
		if (parsed.kind === "help") {
			process.stdout.write(USAGE);
			process.exitCode = 0;
		} else {
			const refusals = runFreezeCheck(parsed.options);
			for (const line of refusals) {
				process.stderr.write(`${line}\n`);
			}
			process.exitCode = refusals.length === 0 ? 0 : 1;
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`${message}\n`);
		if (error instanceof OperationalError && message.includes("--base")) {
			process.stderr.write(USAGE);
		}
		process.exitCode = 2;
	}
}
