import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const pluginRoot = join(repoRoot, "config/agents/plugins/personal");
// Independent oracle: remaining vendored skills until they move to skills-vendored.
const codexNames = ["last30days", "summarize"];
const claudeNames = ["last30days", "summarize"];

test("native manifests preserve the independent per-Harness enabled sets", () => {
	const codex = JSON.parse(readFileSync(join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"));
	const claude = JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"));
	expect(codex.skills).toBe("./library/");
	expect(readdirSync(join(pluginRoot, "library")).sort()).toEqual(codexNames);
	expect(claude.skills.map((entry: string) => entry.split("/").at(-1)).sort()).toEqual(claudeNames);
	for (const entry of claude.skills) expect(existsSync(join(pluginRoot, entry, "SKILL.md"))).toBe(true);
	expect(existsSync(join(pluginRoot, "library/bitbucket"))).toBe(false);
	expect(existsSync(join(pluginRoot, "skills"))).toBe(false);
	expect(existsSync(join(repoRoot, "config/agents/skills/personal"))).toBe(false);
});

test("Matt and openclaw/gogcli are absent from the reviewed source registry", () => {
	const topology = JSON.parse(readFileSync(join(repoRoot, "config/agents/skills/topology.json"), "utf8"));
	const lock = JSON.parse(readFileSync(join(repoRoot, "config/agents/skills/.skill-lock.json"), "utf8"));
	expect(topology.personal).toBeUndefined();
	expect(topology.protectedHarness).toBeUndefined();
	expect(Object.keys(topology.thirdParty)).toHaveLength(2);
	expect(Object.keys(lock.skills)).toHaveLength(2);
	for (const entry of Object.values(topology.thirdParty) as { owner: string }[]) {
		expect(entry.owner).not.toBe("mattpocock/skills");
		expect(entry.owner).not.toBe("openclaw/gogcli");
	}
	for (const entry of Object.values(lock.skills) as { source: string }[]) {
		expect(entry.source).not.toBe("mattpocock/skills");
		expect(entry.source).not.toBe("openclaw/gogcli");
	}
	expect(existsSync(join(repoRoot, "config/agents/skills/third-party/mattpocock"))).toBe(false);
	expect(existsSync(join(repoRoot, "config/agents/skills/third-party/openclaw"))).toBe(false);
});
