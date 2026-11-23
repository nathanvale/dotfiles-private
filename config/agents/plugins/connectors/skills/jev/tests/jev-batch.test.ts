import { execFileSync } from "node:child_process";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { record } from "../scripts/catalogue.ts";
import { runId } from "../scripts/ledger.ts";
import { type Envelope, ITEM_ID, JevMachine, OFFICIAL_MCPORTER, PROVIDER_TOKEN, SERVICE_TOKEN } from "./fixtures/account-fixture.ts";

if (process.env.CI && !OFFICIAL_MCPORTER) throw new Error("CONNECTORS_OFFICIAL_RELEASE_FIXTURE is required for JEV batch packaged process proof");
const qualifiedTest = test.skipIf(!OFFICIAL_MCPORTER);

const PRIVATE_MARKER = "SENTINEL_PRIVATE_BATCH_EXCERPT";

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

function answerFor(choice: "apple" | "pear" = "apple") {
	return {
		model: "jev-1.14.0",
		answers: {
			fruit: {
				type: "choice",
				choice,
				confidence: 0.88,
				probabilities: choice === "apple" ? { apple: 0.9, pear: 0.1 } : { apple: 0.1, pear: 0.9 },
			},
			yes: { type: "noul", noul: choice === "apple" ? 0.97 : 0.03 },
		},
		usage: { input_tokens: 41, output_tokens: 17 },
	};
}

interface RecordedRequest {
	method: string;
	route: string;
	body: unknown;
	authorized: boolean;
	receivedAt: number;
}

type ItemHandler = (request: { body: unknown; index: number; text: string }) => Promise<Response> | Response;

async function batchFixture(
	body: (context: {
		machine: JevMachine;
		requests: RecordedRequest[];
		setHandler(handler: ItemHandler): void;
		run(args: string[], input?: string): Promise<Envelope["result"]>;
		writeBatchFile(payload: unknown, name?: string): string;
	}) => Promise<void>,
	register = true,
): Promise<void> {
	const requests: RecordedRequest[] = [];
	let handler: ItemHandler = ({ index }) =>
		Response.json(answerFor(index % 2 === 0 ? "apple" : "pear"), {
			headers: { "x-typesafe-request-id": `fixture-batch-${index}` },
		});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const route = new URL(request.url).pathname;
			const parsedBody = request.method === "POST" ? await request.json() : null;
			const index = requests.length;
			requests.push({
				method: request.method,
				route,
				body: parsedBody,
				authorized: request.headers.get("authorization") === `Bearer ${PROVIDER_TOKEN}`,
				receivedAt: Date.now(),
			});
			if (route === "/v1/models") {
				return Response.json(
					{ models: [{ name: "jev-1.14.0", description: "Synthetic fixture", release_date: "2026-10-14" }] },
					{ headers: { "x-typesafe-request-id": "fixture-models" } },
				);
			}
			const text = record(parsedBody) && record(parsedBody.state) && typeof parsedBody.state.text === "string" ? parsedBody.state.text : "";
			return handler({ body: parsedBody, index, text });
		},
	});
	const machine = new JevMachine(`http://127.0.0.1:${server.port}`).installCustody();
	writeFileSync(path.join(machine.root, "jev-http-timeout"), "30000");
	const outputs: string[] = [];

	async function run(args: string[], input?: string) {
		const result = await machine.run(args, input);
		outputs.push(result.stdout, result.stderr);
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n")).toHaveLength(1);
		const envelope: Envelope = JSON.parse(result.stdout);
		expect(result.code).toBe(envelope.result.exitCode);
		return envelope.result;
	}

	function writeBatchFile(payload: unknown, name = "private-input.json"): string {
		const file = path.join(machine.root, name);
		writeFileSync(file, typeof payload === "string" ? payload : JSON.stringify(payload), { mode: 0o600 });
		return file;
	}

	try {
		if (register) {
			expect((await run(["auth", "configure", "jev", "--input", JSON.stringify({ item: ITEM_ID })])).causeCode).toBe("SUCCESS_RUN_RECORDED");
		}
		await body({
			machine,
			requests,
			setHandler(next) {
				handler = next;
			},
			run,
			writeBatchFile,
		});
		const sweep = machine.sweepText();
		for (const secret of [
			PROVIDER_TOKEN,
			SERVICE_TOKEN,
			"SENTINEL_AMBIENT_TYPESAFE_TOKEN",
			"SENTINEL_REJECTED_INPUT_SECRET",
			"secret batch error body must never be echoed",
			PRIVATE_MARKER,
		]) {
			for (const surface of [...outputs, sweep]) expect(surface).not.toContain(secret);
		}
		expect(machine.lines("hostile-recorders.jsonl")).toEqual([]);
		expect(machine.lines("hostile-mcporter.jsonl")).toEqual([]);
	} finally {
		machine.dispose();
		server.stop(true);
	}
}

function descendantsOf(rootPid: number): number[] {
	const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map((row) => row.trim().split(/\s+/).map(Number));
	const selected = new Set([rootPid]);
	for (let pass = 0; pass < rows.length; pass += 1) {
		for (const [pid, parent] of rows) {
			if (pid !== undefined && parent !== undefined && selected.has(parent)) selected.add(pid);
		}
	}
	return [...selected];
}

function killTree(rootPid: number): void {
	const pids = descendantsOf(rootPid);
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process may have exited already.
		}
	}
}

qualifiedTest("JEV batch completes all requests in one Provider run with ordered results and private staging cleanup", async () => {
	await batchFixture(async ({ run, requests, machine, writeBatchFile }) => {
		const payload = {
			requests: [
				item("batch-a", `${PRIVATE_MARKER}-a`),
				item("batch-b", `${PRIVATE_MARKER}-b`),
				item("batch-c", `${PRIVATE_MARKER}-c`),
			],
		};
		const file = writeBatchFile(payload);
		const result = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(result.causeCode).toBe("SUCCESS_INFERENCE_COMPLETED");
		expect(result.effects).toMatchObject({
			completed: ["mcporter-bootstrap", "inference-receipt", "paid-inference"],
			uncertain: [],
		});
		expect(result.data?.outcome).toBe("completed");
		expect(result.data?.counts).toEqual({ total: 3, answered: 3, answeredNotRetained: 0, noCall: 0, unknown: 0, notStarted: 0, refused: 0 });
		const rows = result.data?.results as Record<string, unknown>[];
		expect(rows).toHaveLength(3);
		expect(rows.map((row) => [row.index, row.requestKey, row.outcome])).toEqual([
			[0, "batch-a", "answered"],
			[1, "batch-b", "answered"],
			[2, "batch-c", "answered"],
		]);
		expect(requests).toHaveLength(3);
		expect(requests.every((req) => req.authorized && req.route === "/v1/systemone")).toBe(true);
		// One serving Provider startup serves readiness and execution = 1 op read total, not 2*N = 6.
		expect(machine.lines("op-calls.jsonl")).toHaveLength(1);
		const stagedDir = path.join(machine.state, "connectors/private-input");
		expect(readdirSync(stagedDir)).toEqual([]);
		const ledgerDir = path.join(machine.state, "connectors/jev/inferences");
		expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
		expect(readdirSync(ledgerDir)).toHaveLength(6); // 3 .json + 3 .sent
		// Cross-mode dedup: single system_one for batch-a returns noCall without HTTP.
		const singleRepeat = await run(["run", "jev", "system_one", "--input", JSON.stringify(payload.requests[0])]);
		expect(singleRepeat.causeCode).toBe("SUCCESS_UNCHANGED");
		expect(singleRepeat.data?.noCall).toBe(true);
		expect(requests).toHaveLength(3);
	});
}, 30000);

qualifiedTest("JEV batch middle HTTP 500 failure isolates that item without retrying or losing sibling answers", async () => {
	await batchFixture(async ({ run, requests, setHandler, writeBatchFile }) => {
		setHandler(({ text }) => {
			if (text.includes("fail-middle")) {
				return new Response("secret batch error body must never be echoed", { status: 500 });
			}
			return Response.json(answerFor("apple"), { headers: { "x-typesafe-request-id": "fixture-ok" } });
		});
		const file = writeBatchFile({
			requests: [item("http-0", "ok-0"), item("http-1", "fail-middle"), item("http-2", "ok-2")],
		});
		const result = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(result.causeCode).toBe("DOMAIN_INFERENCE_UNKNOWN");
		expect(result.exitCode).toBe(3);
		expect(result.nextAction).toBe("connectors.recover");
		expect(result.data?.counts).toEqual({ total: 3, answered: 2, answeredNotRetained: 0, noCall: 0, unknown: 1, notStarted: 0, refused: 0 });
		const rows = result.data?.results as Record<string, unknown>[];
		expect(rows.map((row) => [row.index, row.requestKey, row.outcome])).toEqual([
			[0, "http-0", "answered"],
			[1, "http-1", "unknown"],
			[2, "http-2", "answered"],
		]);
		expect(rows[0]?.answers).toEqual(answerFor("apple").answers);
		expect(rows[2]?.answers).toEqual(answerFor("apple").answers);
		// Strictly zero HTTP retries: 1 call per request.
		expect(requests).toHaveLength(3);
	});
}, 30000);

qualifiedTest("JEV batch HTTP 429 with Retry-After paces queued unsent requests without retrying the failed request", async () => {
	await batchFixture(async ({ run, requests, setHandler, writeBatchFile }) => {
		setHandler(({ text }) => {
			if (text.includes("rate-limited")) {
				return new Response("secret batch error body must never be echoed", {
					status: 429,
					headers: { "retry-after": "1" },
				});
			}
			return Response.json(answerFor("apple"), { headers: { "x-typesafe-request-id": "fixture-ok" } });
		});
		const file = writeBatchFile({
			requests: [
				item("rl-0", "rate-limited"),
				item("rl-1", "ok-1"),
				item("rl-2", "ok-2"),
				item("rl-3", "ok-3"),
				item("rl-4", "ok-4"),
			],
		});
		const result = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(result.causeCode).toBe("DOMAIN_INFERENCE_UNKNOWN");
		expect(result.data?.counts).toEqual({ total: 5, answered: 4, answeredNotRetained: 0, noCall: 0, unknown: 1, notStarted: 0, refused: 0 });
		// Zero retries: exactly 5 HTTP calls total.
		expect(requests).toHaveLength(5);
		const lastArrival = requests[4]?.receivedAt ?? 0;
		const firstArrival = requests[0]?.receivedAt ?? 0;
		expect(lastArrival - firstArrival).toBeGreaterThanOrEqual(800);
	});
}, 30000);

qualifiedTest("JEV batch unknown reply in the middle followed by rerun refuses only that request and no-calls completed ones", async () => {
	await batchFixture(async ({ run, requests, setHandler, machine, writeBatchFile }) => {
		setHandler(({ text }) => {
			if (text.includes("lost-reply")) return new Response("{broken-json");
			return Response.json(answerFor("apple"), { headers: { "x-typesafe-request-id": "fixture-ok" } });
		});
		const batch = {
			requests: [item("rerun-0", "ok-0"), item("rerun-1", "lost-reply"), item("rerun-2", "ok-2")],
		};
		const file = writeBatchFile(batch);
		const first = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(first.causeCode).toBe("DOMAIN_INFERENCE_UNKNOWN");
		expect(first.data?.counts).toEqual({ total: 3, answered: 2, answeredNotRetained: 0, noCall: 0, unknown: 1, notStarted: 0, refused: 0 });
		expect(requests).toHaveLength(3);
		const opCallsAfterFirst = machine.lines("op-calls.jsonl").length;

		// Rerun exact same batch: 0 HTTP calls, 0 new op reads; only rerun-1 refused, rerun-0 and rerun-2 no-call.
		const rerun = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(rerun.causeCode).toBe("DOMAIN_ADAPTER_REFUSED");
		expect(rerun.exitCode).toBe(3);
		expect(rerun.data?.connectorCause).toBe("inference-replay-blocked");
		expect(rerun.data?.counts).toEqual({ total: 3, answered: 0, answeredNotRetained: 0, noCall: 2, unknown: 0, notStarted: 0, refused: 1 });
		const rerunRows = rerun.data?.results as Record<string, unknown>[];
		expect(rerunRows.map((row) => [row.index, row.requestKey, row.outcome, row.noCall ?? null, row.cause ?? null])).toEqual([
			[0, "rerun-0", "no-call", true, null],
			[1, "rerun-1", "refused", null, "inference-replay-blocked"],
			[2, "rerun-2", "no-call", true, null],
		]);
		expect(requests).toHaveLength(3);
		expect(machine.lines("op-calls.jsonl")).toHaveLength(opCallsAfterFirst);

		// Rerun of only completed items succeeds unchanged with noCall and zero calls.
		const completedOnlyFile = writeBatchFile({ requests: [batch.requests[0], batch.requests[2]] });
		const completedOnly = await run(["run", "jev", "system_one_batch", "--input-file", completedOnlyFile]);
		expect(completedOnly.causeCode).toBe("SUCCESS_UNCHANGED");
		expect(completedOnly.data?.noCall).toBe(true);
		expect(requests).toHaveLength(3);

		// Mixed rerun with one brand-new item dispatches ONLY the new item.
		const mixedFile = writeBatchFile({
			requests: [batch.requests[0], batch.requests[1], item("rerun-3", "brand-new")],
		});
		const mixed = await run(["run", "jev", "system_one_batch", "--input-file", mixedFile]);
		expect(mixed.causeCode).toBe("DOMAIN_INFERENCE_UNKNOWN");
		expect(mixed.data?.counts).toEqual({ total: 3, answered: 1, answeredNotRetained: 0, noCall: 1, unknown: 0, notStarted: 0, refused: 1 });
		expect(requests).toHaveLength(4);
	});
}, 30000);

test("JEV batch refuses repeated requestKey inside one batch before custody or state creation", async () => {
	await batchFixture(async ({ run, requests, machine, writeBatchFile }) => {
		for (const duplicate of [
			{ requests: [item("dup-1", "SENTINEL_REJECTED_INPUT_SECRET"), item("dup-1", "SENTINEL_REJECTED_INPUT_SECRET")] },
			{ requests: [item("dup-1", "first"), item("dup-1", "second")] },
		]) {
			const file = writeBatchFile(duplicate);
			const result = await run(["run", "jev", "system_one_batch", "--input-file", file]);
			expect(result.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
			expect(result.exitCode).toBe(4);
			expect(result.data?.connectorCause).toBe("duplicate-request-key");
		}
		expect(requests).toHaveLength(0);
		expect(machine.lines("op-calls.jsonl")).toEqual([]);
		expect(existsSync(path.join(machine.state, "connectors/jev"))).toBe(false);
	}, false);
}, 30000);

test("JEV batch enforces 8 MiB batch bound, 256 KiB per-item bound, and 500-item count bound before custody", async () => {
	await batchFixture(async ({ run, requests, machine, writeBatchFile }) => {
		// > 8 MiB batch file refused at private-input reader before JSON parse or custody.
		const oversizeFile = writeBatchFile("x".repeat(8 * 1024 * 1024 + 1));
		const overFileRes = await run(["run", "jev", "system_one_batch", "--input-file", oversizeFile]);
		expect(overFileRes.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
		expect(overFileRes.data?.connectorCause).toBe("private-input-invalid");

		// > 8 MiB batch stdin refused before custody.
		const overStdinRes = await run(["run", "jev", "system_one_batch", "--input-file", "-"], "x".repeat(8 * 1024 * 1024 + 1));
		expect(overStdinRes.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
		expect(overStdinRes.data?.connectorCause).toBe("private-input-invalid");

		// Single item inside batch > 256 KiB (total < 8 MiB) refused as input-invalid.
		const overItemFile = writeBatchFile({ requests: [item("big-item", "x".repeat(262_145))] });
		const overItemRes = await run(["run", "jev", "system_one_batch", "--input-file", overItemFile]);
		expect(overItemRes.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
		expect(overItemRes.data?.connectorCause).toBe("input-invalid");

		// > 500 requests refused as input-invalid.
		const tooManyFile = writeBatchFile({ requests: Array.from({ length: 501 }, (_, i) => item(`k-${i}`, "ok")) });
		const tooManyRes = await run(["run", "jev", "system_one_batch", "--input-file", tooManyFile]);
		expect(tooManyRes.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
		expect(tooManyRes.data?.connectorCause).toBe("input-invalid");

		// Single system_one still enforces its 256 KiB ceiling (not widened to 8 MiB).
		const singleOverFile = writeBatchFile(JSON.stringify(item("single-big", "x".repeat(262_145))));
		const singleOverRes = await run(["run", "jev", "system_one", "--input-file", singleOverFile]);
		expect(singleOverRes.causeCode).toBe("SCHEMA_ADAPTER_REFUSED");
		expect(singleOverRes.data?.connectorCause).toBe("private-input-invalid");

		expect(requests).toHaveLength(0);
		expect(machine.lines("op-calls.jsonl")).toEqual([]);
		expect(existsSync(path.join(machine.state, "connectors/jev"))).toBe(false);
	}, false);
}, 30000);

qualifiedTest("JEV killed batch leaves receipts distinguishing completed, unknown (sending), and never-started (reserved)", async () => {
	await batchFixture(async ({ run, setHandler, machine, writeBatchFile }) => {
		let releaseHeld: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			releaseHeld = resolve;
		});
		let heldCount = 0;
		let allHeld: () => void = () => undefined;
		const fourHeld = new Promise<void>((resolve) => {
			allHeld = resolve;
		});
		setHandler(async ({ text }) => {
			if (text.includes("fast-0")) {
				return Response.json(answerFor("apple"), { headers: { "x-typesafe-request-id": "fixture-fast-0" } });
			}
			heldCount += 1;
			if (heldCount === 4) allHeld();
			await held;
			return Response.json(answerFor("pear"), { headers: { "x-typesafe-request-id": "fixture-held" } });
		});

		const items = [
			item("kill-0", "fast-0"),
			item("kill-1", "hold-1"),
			item("kill-2", "hold-2"),
			item("kill-3", "hold-3"),
			item("kill-4", "hold-4"),
			item("kill-5", "queued-5"),
		];
		const file = writeBatchFile({ requests: items });
		const proc = machine.start(["run", "jev", "system_one_batch", "--input-file", file]);
		proc.stdin.end();
		const ledgerDir = path.join(machine.state, "connectors/jev/inferences");
		const fastReceiptPath = path.join(ledgerDir, `${runId("kill-0")}.json`);

		try {
			await Promise.race([
				fourHeld,
				Bun.sleep(15_000).then(() => {
					throw new Error("expected 4 held in-flight requests");
				}),
			]);
			// Prove private staged transport is active while batch runs: requestJson=@ in argv, 0600 staged file.
			const pids = descendantsOf(proc.pid);
			expect(pids.length).toBeGreaterThan(1);
			const argv = execFileSync("/bin/ps", ["-p", pids.join(","), "-o", "args="], { encoding: "utf8" });
			expect(argv).toContain("requestJson=@");
			expect(argv).not.toContain("hold-1");
			const stagedDir = path.join(machine.state, "connectors/private-input");
			const stagedFiles = readdirSync(stagedDir);
			expect(stagedFiles).toHaveLength(1);
			for (const name of stagedFiles) expect(statSync(path.join(stagedDir, name)).mode & 0o777).toBe(0o600);
			// Wait until kill-0's answered receipt is durably flushed before killing.
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (existsSync(fastReceiptPath)) {
					try {
						const parsed = JSON.parse(readFileSync(fastReceiptPath, "utf8")) as { status?: string };
						if (parsed.status === "answered") break;
					} catch {
						// Wait for rename to settle.
					}
				}
				await Bun.sleep(20);
			}
			killTree(proc.pid);
			await proc.exited;
		} finally {
			releaseHeld();
		}

		const recovered = await run(["recover", "jev"]);
		expect(recovered.causeCode).toBe("SUCCESS_UNCHANGED");
		const list = recovered.data?.receipts as { runId: string; status: string }[];
		expect(list).toHaveLength(6);
		const byRunId = new Map(list.map((entry) => [entry.runId, entry.status]));

		// kill-0 completed; kill-1..kill-4 in flight (sending/unknown); kill-5 never started (reserved, no .sent file).
		expect(byRunId.get(runId("kill-0"))).toBe("answered");
		expect(existsSync(path.join(ledgerDir, `${runId("kill-0")}.sent`))).toBe(true);
		for (const key of ["kill-1", "kill-2", "kill-3", "kill-4"]) {
			expect(byRunId.get(runId(key))).toBe("sending");
			expect(existsSync(path.join(ledgerDir, `${runId(key)}.sent`))).toBe(true);
		}
		expect(byRunId.get(runId("kill-5"))).toBe("reserved");
		expect(existsSync(path.join(ledgerDir, `${runId("kill-5")}.sent`))).toBe(false);
	});
}, 30000);

qualifiedTest("JEV batch custody failure refuses with closed cause after one key read and creates no receipts", async () => {
	await batchFixture(async ({ run, requests, machine, writeBatchFile }) => {
		rmSync(path.join(machine.root, "items", `${ITEM_ID}.json`));
		const file = writeBatchFile({ requests: [item("custody-0"), item("custody-1")] });
		const result = await run(["run", "jev", "system_one_batch", "--input-file", file]);
		expect(result.exitCode).toBe(3);
		expect(result.data?.connectorCause).toBe("item-missing");
		expect(result.repairAction).toContain(ITEM_ID);
		expect(machine.lines("op-calls.jsonl")).toHaveLength(1);
		expect(requests).toHaveLength(0);
		expect(existsSync(path.join(machine.state, "connectors/jev/inferences"))).toBe(false);
	});
}, 30000);

qualifiedTest("JEV batch measures N single runs against one batch of N at concurrency 1 and 4 with fixed delay", async () => {
	await batchFixture(async ({ run, setHandler, machine, writeBatchFile }) => {
		const delayMs = 50;
		setHandler(async () => {
			await Bun.sleep(delayMs);
			return Response.json(answerFor("apple"), { headers: { "x-typesafe-request-id": "fixture-timed" } });
		});
		// Warm MCPorter bootstrap once before measuring.
		expect((await run(["run", "jev", "list_models"])).causeCode).toBe("SUCCESS_BOOTSTRAPPED");

		const n = 8;
		const opBeforeSingle = machine.lines("op-calls.jsonl").length;
		const singleStart = performance.now();
		for (let i = 0; i < n; i += 1) {
			const file = writeBatchFile(item(`timed-single-${i}`), `single-${i}.json`);
			expect((await run(["run", "jev", "system_one", "--input-file", file])).causeCode).toBe("SUCCESS_INFERENCE_COMPLETED");
		}
		const singleElapsedMs = performance.now() - singleStart;
		const singleOpReads = machine.lines("op-calls.jsonl").length - opBeforeSingle;

		writeFileSync(path.join(machine.root, "jev-batch-concurrency"), "1");
		const opBeforeSerial = machine.lines("op-calls.jsonl").length;
		const serialFile = writeBatchFile({ requests: Array.from({ length: n }, (_, i) => item(`timed-batch1-${i}`)) }, "batch-serial.json");
		const serialStart = performance.now();
		expect((await run(["run", "jev", "system_one_batch", "--input-file", serialFile])).causeCode).toBe("SUCCESS_INFERENCE_COMPLETED");
		const serialElapsedMs = performance.now() - serialStart;
		const serialOpReads = machine.lines("op-calls.jsonl").length - opBeforeSerial;

		writeFileSync(path.join(machine.root, "jev-batch-concurrency"), "4");
		const opBeforeParallel = machine.lines("op-calls.jsonl").length;
		const parallelFile = writeBatchFile({ requests: Array.from({ length: n }, (_, i) => item(`timed-batch4-${i}`)) }, "batch-parallel.json");
		const parallelStart = performance.now();
		expect((await run(["run", "jev", "system_one_batch", "--input-file", parallelFile])).causeCode).toBe("SUCCESS_INFERENCE_COMPLETED");
		const parallelElapsedMs = performance.now() - parallelStart;
		const parallelOpReads = machine.lines("op-calls.jsonl").length - opBeforeParallel;

		console.info(
			JSON.stringify({
				measurement: "jev-batch-fake-endpoint",
				n,
				fakeDelayMs: delayMs,
				single: { totalMs: Math.round(singleElapsedMs), perRequestMs: Math.round(singleElapsedMs / n), opReads: singleOpReads },
				batchConcurrency1: { totalMs: Math.round(serialElapsedMs), perRequestMs: Math.round(serialElapsedMs / n), opReads: serialOpReads },
				batchConcurrency4: { totalMs: Math.round(parallelElapsedMs), perRequestMs: Math.round(parallelElapsedMs / n), opReads: parallelOpReads },
				notMeasured: ["real 1Password op read latency", "hosted TypeSafe API latency", "TLS/network overhead"],
			}),
		);

		expect(serialOpReads).toBe(1);
		expect(parallelOpReads).toBe(1);
		expect(serialElapsedMs).toBeLessThan(singleElapsedMs);
		expect(parallelElapsedMs).toBeLessThan(serialElapsedMs);
	});
}, 60000);
