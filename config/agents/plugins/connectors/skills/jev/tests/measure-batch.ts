// Measures N single JEV system_one runs against one system_one_batch of N
// run sequentially (concurrency 1) and concurrently (concurrency 4) through
// real MCPorter and the compiled Provider against a fixed-delay fake endpoint.
//
// Usage: bun run config/agents/plugins/connectors/skills/jev/tests/measure-batch.ts [N] [delayMs]
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdapterRequest, ExecutionCapabilities } from "../../../bin/adapters/contract.ts";
import { loadOneManifest } from "../../../bin/manifest.ts";
import { ownedDirectory } from "../../../bin/private-state.ts";
import { compileFrontDoor } from "../../../tests/compile-front-door.ts";
import { FAKE_OP_LAUNCHER, KEYCHAIN_LEAF, REQUIREMENTS, SHIPPED_ROOT } from "../../atlassian/tests/fixtures/plugin-copy.ts";
import { jevAdapter } from "../adapter.ts";
import { ITEM_ID, PROVIDER_TOKEN, SERVICE_TOKEN } from "./fixtures/account-fixture.ts";

const N = Math.max(1, Number(process.argv[2] ?? "8"));
const DELAY_MS = Math.max(0, Number(process.argv[3] ?? "50"));
const realMcporter = Bun.which("mcporter");
if (!realMcporter) {
	console.error("mcporter is required on PATH to run measure-batch.ts");
	process.exit(1);
}

const ENDPOINT_LEAF = path.join("skills", "jev", "scripts", "endpoint.ts");
const FAKE_ENDPOINT = path.join(import.meta.dir, "fixtures", "endpoint-fake.ts");
const FAKE_READER = path.resolve(import.meta.dir, "..", "..", "atlassian", "tests", "fixtures", "keychain-read-fake.ts");
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function item(requestKey: string) {
	return {
		requestKey,
		model: "jev-1.14.0",
		state: { text: `Synthetic benchmark item ${requestKey}` },
		questions: {
			fruit: { type: "choice", instructions: "Choose fruit", criteria: { apple: "An apple", pear: "A pear" } },
			yes: { type: "noul", instructions: "Is this an apple?", criteria: { true: "Yes", false: "No" } },
		},
	};
}

const ANSWER = {
	model: "jev-1.14.0",
	answers: {
		fruit: { type: "choice", choice: "apple", confidence: 0.88, probabilities: { apple: 0.9, pear: 0.1 } },
		yes: { type: "noul", noul: 0.97 },
	},
	usage: { input_tokens: 41, output_tokens: 17 },
};

async function loopbackPermitted(): Promise<boolean> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
	try {
		const res = await fetch(`http://127.0.0.1:${server.port}/`);
		return res.ok;
	} catch {
		return false;
	} finally {
		server.stop(true);
	}
}

function inProcessDelayEndpointSource(): string {
	return `import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
const root = path.dirname(process.env.HOME ?? "/nonexistent");
const timeoutFile = path.join(root, "jev-http-timeout");
const concurrencyFile = path.join(root, "jev-batch-concurrency");
const delayFile = path.join(root, "jev-fake-delay");
export const API_ORIGIN = "http://127.0.0.1:1";
export const HTTP_TIMEOUT_MS = existsSync(timeoutFile) ? Number(readFileSync(timeoutFile, "utf8")) : 30_000;
export const BATCH_CONCURRENCY = existsSync(concurrencyFile) ? Number(readFileSync(concurrencyFile, "utf8")) : 4;
const delayMs = existsSync(delayFile) ? Number(readFileSync(delayFile, "utf8")) : 50;
const ANSWER = ${JSON.stringify(ANSWER)};
export const fetchApi = (async (input: string | URL | Request) => {
	const route = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
	if (route === "/v1/models") {
		return Response.json(
			{ models: [{ name: "jev-1.14.0", description: "Synthetic fixture", release_date: "2026-10-14" }] },
			{ headers: { "x-typesafe-request-id": "measure-models" } },
		);
	}
	await Bun.sleep(delayMs);
	return Response.json(ANSWER, { headers: { "x-typesafe-request-id": "measure-answer" } });
}) as typeof fetch;
`;
}

function buildCopy(useLoopback: boolean): string {
	const copy = mkdtempSync(path.join(os.tmpdir(), "connectors-jev-measure-plugin-"));
	chmodSync(copy, 0o700);
	cpSync(SHIPPED_ROOT, copy, { recursive: true, verbatimSymlinks: true });
	writeFileSync(path.join(copy, KEYCHAIN_LEAF), readFileSync(FAKE_READER));
	writeFileSync(path.join(copy, ENDPOINT_LEAF), useLoopback ? readFileSync(FAKE_ENDPOINT) : inProcessDelayEndpointSource());
	const manifest = JSON.parse(readFileSync(path.join(SHIPPED_ROOT, REQUIREMENTS), "utf8")) as { sources: { op: Record<string, unknown> } };
	manifest.sources.op.binarySha256 = sha256(FAKE_OP_LAUNCHER);
	writeFileSync(path.join(copy, REQUIREMENTS), `${JSON.stringify(manifest, null, "\t")}\n`);
	compileFrontDoor(path.join(copy, "bin", "connectors.ts"), path.join(copy, "bin", "connectors"));
	return copy;
}

const useLoopback = await loopbackPermitted();
const pluginCopy = buildCopy(useLoopback);
const root = mkdtempSync(path.join(os.tmpdir(), "connectors-jev-measure-run-"));
const home = path.join(root, "home");
const state = path.join(home, ".local", "state");
let server: ReturnType<typeof Bun.serve> | null = null;

try {
	mkdirSync(path.join(home, "Library", "Keychains"), { recursive: true });
	if (!ownedDirectory(path.join(state, "connectors")).ok) throw new Error("failed to create state dir");
	if (useLoopback) {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (new URL(req.url).pathname === "/v1/models") {
					return Response.json(
						{ models: [{ name: "jev-1.14.0", description: "Synthetic fixture", release_date: "2026-10-14" }] },
						{ headers: { "x-typesafe-request-id": "measure-models" } },
					);
				}
				await Bun.sleep(DELAY_MS);
				return Response.json(ANSWER, { headers: { "x-typesafe-request-id": "measure-answer" } });
			},
		});
	}
	writeFileSync(path.join(root, "jev-endpoint"), server ? `http://127.0.0.1:${server.port}` : "http://127.0.0.1:1");
	writeFileSync(path.join(root, "jev-http-timeout"), "30000");
	writeFileSync(path.join(root, "jev-fake-delay"), String(DELAY_MS));
	writeFileSync(path.join(root, "expected-service-token"), SERVICE_TOKEN);
	writeFileSync(path.join(root, "expected-provider-token"), PROVIDER_TOKEN);
	writeFileSync(
		path.join(root, "keychain-item.json"),
		JSON.stringify({
			keychain: path.join(home, "Library", "Keychains", "login.keychain-db"),
			service: "connectors.1password.service-account",
			account: "connectors",
		}),
	);
	writeFileSync(path.join(root, "keychain-token"), SERVICE_TOKEN, { mode: 0o600 });
	const reqManifest = JSON.parse(readFileSync(path.join(pluginCopy, REQUIREMENTS), "utf8")) as {
		pins: { op: string };
		sources: { op: { binarySha256: string } };
	};
	const opName = `op-${reqManifest.pins.op}-${reqManifest.sources.op.binarySha256}`;
	const opDir = path.join(state, "connectors", "setup", "op");
	if (!ownedDirectory(opDir).ok) throw new Error("failed to create op dir");
	writeFileSync(path.join(opDir, opName), FAKE_OP_LAUNCHER, { mode: 0o700 });
	writeFileSync(path.join(opDir, "op-selected"), opName, { mode: 0o600 });
	mkdirSync(path.join(root, "items"), { recursive: true });
	writeFileSync(
		path.join(root, "items", `${ITEM_ID}.json`),
		JSON.stringify({ id: ITEM_ID, version: 1, fields: [{ id: "credential", label: "credential", value: PROVIDER_TOKEN }] }),
	);

	const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: root, XDG_STATE_HOME: state };
	const skillsRoot = path.join(pluginCopy, "skills");
	const manifest = loadOneManifest(skillsRoot, "jev", new Set(["jev"]));
	const driver = path.join(root, "driver.ts");
	writeFileSync(
		driver,
		`import path from "node:path";
import { jevAdapter } from ${JSON.stringify(path.join(pluginCopy, "skills/jev/adapter.ts"))};
import { loadOneManifest } from ${JSON.stringify(path.join(pluginCopy, "bin/manifest.ts"))};
const payload = JSON.parse(await new Response(Bun.stdin.stream()).text());
const skillsRoot = path.join(${JSON.stringify(pluginCopy)}, "skills");
const manifest = loadOneManifest(skillsRoot, "jev", new Set(["jev"]));
const prepared = jevAdapter.prepare!({ action: payload.action, manifest, selectors: {}, skillsRoot, env: process.env });
const out = prepared.kind === "execute"
	? await prepared.execute({
		selectMcporter: async () => ${JSON.stringify(realMcporter)},
		internalCommand: (role) => [path.join(${JSON.stringify(pluginCopy)}, "bin", "connectors"), "__internal", "jev", role],
	})
	: prepared;
process.stdout.write(JSON.stringify(out));
`,
	);

	async function runAction(action: AdapterRequest["action"]) {
		if (!useLoopback) {
			const prepared = jevAdapter.prepare!({ action, manifest, selectors: {}, skillsRoot, env });
			if (prepared.kind !== "execute") return prepared;
			const caps: ExecutionCapabilities = {
				selectMcporter: async () => realMcporter!,
				internalCommand: (role) => [path.join(pluginCopy, "bin", "connectors"), "__internal", "jev", role],
			};
			return prepared.execute(caps);
		}
		const proc = Bun.spawn([process.execPath, driver], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		proc.stdin.write(JSON.stringify({ action }));
		proc.stdin.end();
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0 || stderr !== "") throw new Error(`driver failed (${code}): ${stderr}`);
		return JSON.parse(stdout) as { kind: string };
	}

	function opCallCount(): number {
		const file = path.join(root, "op-calls.jsonl");
		return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0;
	}

	const configured = await runAction({ kind: "auth", verb: "configure", loginOptions: [], input: { item: ITEM_ID } });
	if (configured.kind !== "recorded") throw new Error(`configure failed: ${JSON.stringify(configured)}`);

	// Warm once with list_models so OS caches and MCPorter startup settle.
	const warm = await runAction({ kind: "run", operation: "list_models", input: {} });
	if (warm.kind !== "success") throw new Error(`warmup failed: ${JSON.stringify(warm)}`);

	// 1. N single system_one runs
	const opBeforeSingle = opCallCount();
	const singleStart = performance.now();
	for (let i = 0; i < N; i += 1) {
		const res = await runAction({ kind: "run", operation: "system_one", input: item(`single-${i}`) });
		if (res.kind !== "inference-completed") throw new Error(`single-${i} failed: ${JSON.stringify(res)}`);
	}
	const singleMs = performance.now() - singleStart;
	const singleOpReads = opCallCount() - opBeforeSingle;

	// 2. One batch of N at concurrency 1 (one at a time)
	writeFileSync(path.join(root, "jev-batch-concurrency"), "1");
	const opBeforeBatch1 = opCallCount();
	const batch1Start = performance.now();
	const batch1Res = await runAction({
		kind: "run",
		operation: "system_one_batch",
		input: { requests: Array.from({ length: N }, (_, i) => item(`batch1-${i}`)) },
	});
	const batch1Ms = performance.now() - batch1Start;
	const batch1OpReads = opCallCount() - opBeforeBatch1;
	if (batch1Res.kind !== "inference-completed") throw new Error(`batch1 failed: ${JSON.stringify(batch1Res)}`);

	// 3. One batch of N at concurrency 4 (four at a time)
	writeFileSync(path.join(root, "jev-batch-concurrency"), "4");
	const opBeforeBatch4 = opCallCount();
	const batch4Start = performance.now();
	const batch4Res = await runAction({
		kind: "run",
		operation: "system_one_batch",
		input: { requests: Array.from({ length: N }, (_, i) => item(`batch4-${i}`)) },
	});
	const batch4Ms = performance.now() - batch4Start;
	const batch4OpReads = opCallCount() - opBeforeBatch4;
	if (batch4Res.kind !== "inference-completed") throw new Error(`batch4 failed: ${JSON.stringify(batch4Res)}`);

	const report = {
		n: N,
		fakeDelayMs: DELAY_MS,
		transportMode: useLoopback ? "loopback-http" : "in-provider-fixed-delay-stub (loopback TCP blocked by sandbox)",
		singleRuns: { totalMs: Math.round(singleMs), msPerRequest: Math.round(singleMs / N), opReads: singleOpReads },
		batchConcurrency1: { totalMs: Math.round(batch1Ms), msPerRequest: Math.round(batch1Ms / N), opReads: batch1OpReads },
		batchConcurrency4: { totalMs: Math.round(batch4Ms), msPerRequest: Math.round(batch4Ms / N), opReads: batch4OpReads },
		notMeasuredByFake: [
			"real 1Password op key read latency (~1.4 s per read on macOS)",
			"hosted TypeSafe API inference latency and tail outliers",
			"TLS handshake and network RTT",
			"real organization RPS/TPS rate limits",
		],
	};
	console.log(JSON.stringify(report, null, 2));
} finally {
	server?.stop(true);
	rmSync(root, { recursive: true, force: true });
	rmSync(pluginCopy, { recursive: true, force: true });
}
