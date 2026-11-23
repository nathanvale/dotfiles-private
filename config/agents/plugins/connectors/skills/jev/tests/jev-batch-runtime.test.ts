import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AdapterRequest, Executed, ExecutionCapabilities } from "../../../bin/adapters/contract.ts";
import { loadOneManifest } from "../../../bin/manifest.ts";
import { jevAdapter } from "../adapter.ts";
import { receipt, runId } from "../scripts/ledger.ts";
import { inferenceBatch } from "../scripts/provider.ts";
import { ITEM_ID, JevMachine, PROVIDER_TOKEN, SERVICE_TOKEN } from "./fixtures/account-fixture.ts";

const realMcporter = Bun.which("mcporter");
const mcporterTest = test.skipIf(!realMcporter);

function item(requestKey: string, text = `Synthetic item ${requestKey}`) {
	return {
		requestKey,
		model: "jev-1.14.0",
		state: { text },
		questions: {
			fruit: {
				type: "choice",
				instructions: "Choose fruit",
				criteria: { apple: "An apple", pear: "A pear" },
			},
			yes: {
				type: "noul",
				instructions: "Is this an apple?",
				criteria: { true: "Yes", false: "No" },
			},
		},
	};
}

type Outcome = Executed | { kind: "inspected"; data: Record<string, unknown> } | { kind: "refused"; refusal: unknown };

async function adapterFixture(
	body: (context: {
		machine: JevMachine;
		env: Record<string, string>;
		execute(action: AdapterRequest["action"], mcporterBinary?: string): Promise<Outcome>;
	}) => Promise<void>,
): Promise<void> {
	const machine = new JevMachine("http://127.0.0.1:1").installCustody();
	writeFileSync(path.join(machine.root, "jev-http-timeout"), "30000");
	const env = {
		HOME: machine.home,
		PATH: `${machine.hostileBin}:/usr/bin:/bin`,
		TMPDIR: machine.root,
		XDG_STATE_HOME: machine.state,
	};
	const skillsRoot = path.join(machine.pluginRoot, "skills");
	const manifest = loadOneManifest(skillsRoot, "jev", new Set(["jev"]));

	async function execute(action: AdapterRequest["action"], mcporterBinary: string = realMcporter ?? ""): Promise<Outcome> {
		const prepared = jevAdapter.prepare!({
			action,
			manifest,
			selectors: {},
			skillsRoot,
			env,
		});
		if (prepared.kind === "refused" || prepared.kind === "inspected") return prepared;
		if (prepared.kind !== "execute") throw new Error(`unexpected prepared kind: ${prepared.kind}`);
		const capabilities: ExecutionCapabilities = {
			selectMcporter: async () => mcporterBinary,
			internalCommand: (role) => [path.join(machine.pluginRoot, "bin", "connectors"), "__internal", "jev", role],
		};
		return prepared.execute(capabilities);
	}

	try {
		const configured = await execute({ kind: "auth", verb: "configure", loginOptions: [], input: { item: ITEM_ID } });
		expect(configured.kind).toBe("recorded");
		await body({ machine, env, execute });
		const sweep = machine.sweepText();
		for (const secret of [PROVIDER_TOKEN, SERVICE_TOKEN]) {
			expect(sweep).not.toContain(secret);
		}
		expect(machine.lines("hostile-recorders.jsonl")).toEqual([]);
	} finally {
		machine.dispose();
	}
}

// Item 3 (RED before fix): batch must read the credential exactly once per run (no separate preflight read),
// and a custody failure must refuse with the exact closed cause and zero ledger receipts.
mcporterTest("JEV batch reads the credential once per run and refuses missing-item custody without creating receipts", async () => {
	await adapterFixture(async ({ execute, machine }) => {
		const batchInput = { requests: [item("once-0"), item("once-1"), item("once-2")] };
		await execute({ kind: "run", operation: "system_one_batch", input: batchInput });
		// Even before any HTTP reply arrives, the real MCPorter + compiled Provider executed custody.
		// Exactly 1 op read (serving Provider only), never 2 (preflight + serving Provider).
		expect(machine.lines("op-calls.jsonl")).toHaveLength(1);
	});

	await adapterFixture(async ({ execute, machine }) => {
		rmSync(path.join(machine.root, "items", `${ITEM_ID}.json`));
		const batchInput = { requests: [item("missing-0"), item("missing-1")] };
		const res = await execute({ kind: "run", operation: "system_one_batch", input: batchInput });
		expect(res.kind).toBe("refused");
		if (res.kind !== "refused") throw new Error("expected refused");
		const refusal = res.refusal as { connectorCause: string; repair: string };
		expect(refusal.connectorCause).toBe("item-missing");
		expect(refusal.repair).toContain(ITEM_ID);
		expect(machine.lines("op-calls.jsonl")).toHaveLength(1);
		expect(existsSync(path.join(machine.state, "connectors/jev/inferences"))).toBe(false);
	});
}, 30000);

// Item 1 (RED before fix): when the batch transport reply is lost after some items completed
// (receipt status === "answered") while another item is in flight (status === "sending"),
// completed siblings must be reported as answered-not-retained (impossible to read as having
// answers) with resend guidance, the in-flight item as unknown, and reruns must send nothing.
test("JEV batch with lost transport reply reports actionable answered-not-retained rows, blocks unknown replay, and sends nothing on rerun", async () => {
	await adapterFixture(async ({ execute, machine }) => {
		const ledgerModule = path.join(machine.pluginRoot, "skills/jev/scripts/ledger.ts");
		const shim = path.join(machine.root, "lost-reply-mcporter.ts");
		// Simulates a Provider that reserves all 3 items, completes lost-0 and lost-1
		// (durable answered receipts), starts lost-2 (sending + .sent), and then loses
		// the transport reply (non-zero exit, empty stdout).
		writeFileSync(
			shim,
			`#!${process.execPath}
import { readFileSync } from "node:fs";
import { claimSend, reserve, save } from ${JSON.stringify(ledgerModule)};
const arg = process.argv.find((token) => token.startsWith("requestJson=@"));
if (!arg) process.exit(2);
const stagedPath = arg.slice("requestJson=@".length);
const payload = JSON.parse(readFileSync(stagedPath, "utf8")) as { requests: { requestKey: string; model: string; state: unknown; questions: unknown }[] };
for (const entry of payload.requests) {
	reserve(process.env, entry as never);
}
for (const [idx, entry] of payload.requests.entries()) {
	const sending = claimSend(process.env, entry as never);
	if (!sending) continue;
	if (idx < 2) {
		save(process.env, { ...sending, status: "answered", requestId: "req-" + idx, usage: { input_tokens: 41, output_tokens: 17 } });
	}
}
process.exit(1);
`,
		);
		chmodSync(shim, 0o700);

		const batchInput = {
			requests: [item("lost-0"), item("lost-1"), item("lost-2")],
		};
		const first = await execute({ kind: "run", operation: "system_one_batch", input: batchInput }, shim);
		expect(first.kind).toBe("inference-unknown");
		if (first.kind !== "inference-unknown") throw new Error("expected inference-unknown");
		expect(first.repair).toContain("answered-not-retained");
		expect(first.repair).toContain("new requestKey");
		expect(first.data.counts).toEqual({
			total: 3,
			answered: 0,
			answeredNotRetained: 2,
			noCall: 0,
			unknown: 1,
			notStarted: 0,
			refused: 0,
		});
		const rows = first.data.results as Record<string, unknown>[];
		expect(rows.map((row) => [row.index, row.requestKey, row.outcome, row.cause ?? null])).toEqual([
			[0, "lost-0", "answered-not-retained", null],
			[1, "lost-1", "answered-not-retained", null],
			[2, "lost-2", "unknown", "inference-outcome-unknown"],
		]);
		for (const idx of [0, 1]) {
			const row = rows[idx];
			expect(row).toBeDefined();
			expect("answers" in (row ?? {})).toBe(false);
			expect(row?.resultNotRetained).toBe(true);
			expect(row?.requestId).toBe(`req-${idx}`);
			expect(row?.usage).toEqual({ input_tokens: 41, output_tokens: 17 });
			expect(typeof row?.repairAction).toBe("string");
			expect(String(row?.repairAction)).toContain("paid");
			expect(String(row?.repairAction)).toContain("not");
			expect(String(row?.repairAction)).toContain("new requestKey");
		}
		expect(existsSync(path.join(machine.state, "connectors/jev/inferences", `${runId("lost-2")}.sent`))).toBe(true);

		// Rerun: zero transport invocations, completed items no-call (no answers), in-flight item refused (none replayed).
		const neverRun = path.join(machine.root, "must-not-run.ts");
		writeFileSync(neverRun, `#!${process.execPath}\nprocess.exit(99);\n`);
		chmodSync(neverRun, 0o700);
		const rerun = await execute({ kind: "run", operation: "system_one_batch", input: batchInput }, neverRun);
		expect(rerun.kind).toBe("refused");
		if (rerun.kind !== "refused") throw new Error("expected refused");
		const rerunData = (rerun.refusal as { data?: Record<string, unknown> }).data;
		expect(rerunData?.counts).toEqual({
			total: 3,
			answered: 0,
			answeredNotRetained: 0,
			noCall: 2,
			unknown: 0,
			notStarted: 0,
			refused: 1,
		});
		const rerunRows = rerunData?.results as Record<string, unknown>[];
		expect(rerunRows.map((row) => [row.index, row.requestKey, row.outcome, row.cause ?? null])).toEqual([
			[0, "lost-0", "no-call", null],
			[1, "lost-1", "no-call", null],
			[2, "lost-2", "refused", "inference-replay-blocked"],
		]);
		expect("answers" in (rerunRows[0] ?? {})).toBe(false);
		expect("answers" in (rerunRows[1] ?? {})).toBe(false);
	});
}, 30000);

// Item 3: resending one answered-not-retained item under a new requestKey makes exactly one
// new HTTP call and returns its verified answer while leaving prior receipts intact.
test("JEV resending one answered-not-retained item under a new requestKey makes one HTTP call and returns its answer", async () => {
	await adapterFixture(async ({ env, execute, machine }) => {
		const ledgerModule = path.join(machine.pluginRoot, "skills/jev/scripts/ledger.ts");
		const providerModule = path.join(machine.pluginRoot, "skills/jev/scripts/provider.ts");
		const lostShim = path.join(machine.root, "lost-reply-before-resend.ts");
		writeFileSync(
			lostShim,
			`#!${process.execPath}
import { readFileSync } from "node:fs";
import { claimSend, reserve, save } from ${JSON.stringify(ledgerModule)};
const arg = process.argv.find((token) => token.startsWith("requestJson=@"));
if (!arg) process.exit(2);
const payload = JSON.parse(readFileSync(arg.slice("requestJson=@".length), "utf8")) as { requests: { requestKey: string }[] };
for (const entry of payload.requests) reserve(process.env, entry as never);
for (const [idx, entry] of payload.requests.entries()) {
	const sending = claimSend(process.env, entry as never);
	if (!sending) continue;
	if (idx === 0) {
		save(process.env, { ...sending, status: "answered", requestId: "req-lost-0", usage: { input_tokens: 41, output_tokens: 17 } });
	}
}
process.exit(1);
`,
		);
		chmodSync(lostShim, 0o700);

		const original = item("orig-0", "Resend synthetic apple");
		const first = await execute(
			{ kind: "run", operation: "system_one_batch", input: { requests: [original, item("orig-1", "Held item")] } },
			lostShim,
		);
		expect(first.kind).toBe("inference-unknown");
		if (first.kind !== "inference-unknown") throw new Error("expected inference-unknown");
		const firstRows = first.data.results as Record<string, unknown>[];
		expect(firstRows[0]?.outcome).toBe("answered-not-retained");
		expect(firstRows[0]?.resultNotRetained).toBe(true);
		expect(firstRows[1]?.outcome).toBe("unknown");

		// Now resend only that item under a deliberate new requestKey through real inferenceBatch + recording fetcher.
		const httpLog = path.join(machine.root, "resend-http.jsonl");
		const liveShim = path.join(machine.root, "live-resend-mcporter.ts");
		writeFileSync(
			liveShim,
			`#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { inferenceBatch } from ${JSON.stringify(providerModule)};
const arg = process.argv.find((token) => token.startsWith("requestJson=@"));
if (!arg) process.exit(2);
const payload = JSON.parse(readFileSync(arg.slice("requestJson=@".length), "utf8"));
const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
	appendFileSync(${JSON.stringify(httpLog)}, JSON.stringify({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) }) + "\\n");
	return Response.json(
		{
			model: "jev-1.14.0",
			answers: {
				fruit: { type: "choice", choice: "apple", confidence: 0.91, probabilities: { apple: 0.91, pear: 0.09 } },
				yes: { type: "noul", noul: 0.96 },
			},
			usage: { input_tokens: 41, output_tokens: 17 },
		},
		{ headers: { "x-typesafe-request-id": "req-resend-0" } },
	);
}) as typeof fetch;
const batchResult = await inferenceBatch(payload, "fixture-cred", { env: process.env, fetcher });
process.stdout.write(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(batchResult) }] }));
`,
		);
		chmodSync(liveShim, 0o700);

		const resendItem = { ...original, requestKey: "orig-0-resend" };
		const resent = await execute({ kind: "run", operation: "system_one_batch", input: { requests: [resendItem] } }, liveShim);
		expect(resent.kind).toBe("inference-completed");
		if (resent.kind !== "inference-completed") throw new Error("expected inference-completed");
		expect(resent.data.counts).toEqual({
			total: 1,
			answered: 1,
			answeredNotRetained: 0,
			noCall: 0,
			unknown: 0,
			notStarted: 0,
			refused: 0,
		});
		const resentRows = resent.data.results as Record<string, unknown>[];
		expect(resentRows).toHaveLength(1);
		expect(resentRows[0]).toMatchObject({
			index: 0,
			requestKey: "orig-0-resend",
			outcome: "answered",
			requestId: "req-resend-0",
			answers: {
				fruit: { type: "choice", choice: "apple", confidence: 0.91, probabilities: { apple: 0.91, pear: 0.09 } },
				yes: { type: "noul", noul: 0.96 },
			},
		});
		const httpCalls = machine.lines<{ url: string; body: { state: { text: string } } }>("resend-http.jsonl");
		expect(httpCalls).toHaveLength(1);
		expect(httpCalls[0]?.body.state.text).toBe("Resend synthetic apple");
		// Prior receipts remain untouched and the new key recorded its own answered receipt.
		expect(receipt(env, runId("orig-0"))?.status).toBe("answered");
		expect(receipt(env, runId("orig-1"))?.status).toBe("sending");
		expect(receipt(env, runId("orig-0-resend"))?.status).toBe("answered");
	});
}, 30000);

// Item 1b (RED before fix): transport timeout must cover throttled serialized execution, not assume concurrency 4.
test("JEV batch transport timeout covers serialized throttled execution instead of assuming concurrency 4", async () => {
	await adapterFixture(async ({ execute, machine }) => {
		const argsLog = path.join(machine.root, "captured-mcporter-argv.json");
		const captureShim = path.join(machine.root, "capture-mcporter.ts");
		writeFileSync(
			captureShim,
			`#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ outcome: "custody-refused", cause: "item-missing" }));
`,
		);
		chmodSync(captureShim, 0o700);

		const batchInput = {
			requests: Array.from({ length: 10 }, (_, idx) => item(`timeout-${idx}`)),
		};
		await execute({ kind: "run", operation: "system_one_batch", input: batchInput }, captureShim);
		const argv = JSON.parse(readFileSync(argsLog, "utf8")) as string[];
		const timeoutIndex = argv.indexOf("--timeout");
		expect(timeoutIndex).toBeGreaterThan(-1);
		const timeoutMs = Number(argv[timeoutIndex + 1]);
		// 10 items serialized under 429 throttling: 10 * (30_000 ms HTTP + 10_000 ms max Retry-After) = 400_000 ms.
		expect(timeoutMs).toBeGreaterThanOrEqual(400_000);
	});
}, 30000);

// Item 1c: Provider drains and returns partial rows before the batch deadline expires:
// completed sibling keeps its verified answers, in-flight sibling aborts to unknown,
// queued unstarted sibling stays not-started (reserved receipt, no .sent claim).
test("JEV provider drains and returns partial rows before the batch deadline without starting remaining items", async () => {
	await adapterFixture(async ({ env, machine }) => {
		let calls = 0;
		const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
			calls += 1;
			const parsed = JSON.parse(String(init?.body ?? "{}")) as { state?: { text?: string } };
			const text = parsed.state?.text ?? "";
			if (text.includes("fast-0")) {
				return Response.json(
					{
						model: "jev-1.14.0",
						answers: {
							fruit: { type: "choice", choice: "apple", confidence: 0.88, probabilities: { apple: 0.9, pear: 0.1 } },
							yes: { type: "noul", noul: 0.97 },
						},
						usage: { input_tokens: 41, output_tokens: 17 },
					},
					{ headers: { "x-typesafe-request-id": "drain-fast-0" } },
				);
			}
			// Simulate a slow in-flight item that outlives the batch drain deadline.
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		}) as typeof fetch;

		const batch = {
			requests: [item("drain-0", "fast-0"), item("drain-1", "slow-1"), item("drain-2", "queued-2")],
		};
		const raw = (await inferenceBatch(batch, "fixture-cred", {
			concurrency: 1,
			deadlineMs: Date.now() + 120,
			env,
			fetcher,
		})) as { outcome: string; results: Record<string, unknown>[] };

		expect(raw.outcome).toBe("batch");
		expect(raw.results.map((row) => [row.index, row.requestKey, row.outcome])).toEqual([
			[0, "drain-0", "answered"],
			[1, "drain-1", "unknown"],
			[2, "drain-2", "not-started"],
		]);
		expect(raw.results[0]?.answers).toBeDefined();
		expect(calls).toBe(2);
		const ledgerDir = path.join(machine.state, "connectors/jev/inferences");
		expect(receipt(env, runId("drain-0"))?.status).toBe("answered");
		expect(receipt(env, runId("drain-1"))?.status).toBe("unknown");
		expect(receipt(env, runId("drain-2"))?.status).toBe("reserved");
		expect(existsSync(path.join(ledgerDir, `${runId("drain-2")}.sent`))).toBe(false);
	});
}, 30000);

// Item 4 (RED before fix): a batch whose drain deadline has already passed once its
// reservations are written must claim no send and make no HTTP call.
test("JEV provider starts nothing when the drain deadline has already passed after reservations", async () => {
	await adapterFixture(async ({ env, machine }) => {
		let calls = 0;
		const fetcher = (async (_url: string | URL | Request, _init?: RequestInit) => {
			calls += 1;
			return Response.json(
				{
					model: "jev-1.14.0",
					answers: {
						fruit: { type: "choice", choice: "apple", confidence: 0.88, probabilities: { apple: 0.9, pear: 0.1 } },
						yes: { type: "noul", noul: 0.97 },
					},
					usage: { input_tokens: 41, output_tokens: 17 },
				},
				{ headers: { "x-typesafe-request-id": "should-not-run" } },
			);
		}) as typeof fetch;

		const batch = { requests: [item("budget-0"), item("budget-1")] };
		const raw = (await inferenceBatch(batch, "fixture-cred", {
			deadlineMs: Date.now() - 1,
			env,
			fetcher,
		})) as { outcome: string; results: Record<string, unknown>[] };

		expect(raw.outcome).toBe("batch");
		expect(calls).toBe(0);
		expect(raw.results.map((row) => [row.index, row.requestKey, row.outcome, row.cause])).toEqual([
			[0, "budget-0", "not-started", "batch-interrupted"],
			[1, "budget-1", "not-started", "batch-interrupted"],
		]);
		const ledgerDir = path.join(machine.state, "connectors/jev/inferences");
		expect(receipt(env, runId("budget-0"))?.status).toBe("reserved");
		expect(receipt(env, runId("budget-1"))?.status).toBe("reserved");
		expect(existsSync(path.join(ledgerDir, `${runId("budget-0")}.sent`))).toBe(false);
		expect(existsSync(path.join(ledgerDir, `${runId("budget-1")}.sent`))).toBe(false);
	});
}, 30000);
