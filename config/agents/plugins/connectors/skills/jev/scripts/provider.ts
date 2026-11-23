import { providerProcess } from "../../../bin/provider-process.ts";
import type { EnvironmentSource } from "../../../bin/safe-environment.ts";
import { type CustodyFailure, contextItem, readCredential } from "./custody/index.ts";
import { BATCH_RETURN_MARGIN_MS, batchInferenceInput, batchTimeoutMs, hasDuplicateRequestKeys, type InferenceInput, inferenceInput, inferenceResponse, MAX_COOLDOWN_MS, modelsResponse, operationInput, record, WIRE_TOOL_SCHEMAS } from "./catalogue.ts";
import { API_ORIGIN, BATCH_CONCURRENCY, fetchApi, HTTP_TIMEOUT_MS } from "./endpoint.ts";
import { claimSend, reserve, save } from "./ledger.ts";
const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const DEFAULT_COOLDOWN_MS = 500;
const RATE_LIMIT_STATUSES = new Set([429, 529]);
const proc = providerProcess("jev-provider");
const fail: typeof proc.fail = proc.fail;
const write = (message: unknown) => {
	process.stdout.write(`${JSON.stringify(message)}\n`);
};
const requestIdOf = (response: Response) => {
	const id = response.headers.get("x-typesafe-request-id");
	return id !== null && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
};
function retryAfterMs(response: Response): number | null {
	const raw = response.headers.get("retry-after")?.trim();
	if (!raw) return null;
	if (/^\d+$/.test(raw)) return Math.min(MAX_COOLDOWN_MS, Number(raw) * 1000);
	const timestamp = Date.parse(raw);
	return Number.isFinite(timestamp) ? Math.min(MAX_COOLDOWN_MS, Math.max(0, timestamp - Date.now())) : null;
}
async function http(route: string, credential: string, body?: string, signal?: AbortSignal, fetcher: typeof fetch = fetchApi): Promise<Response> {
	const timeoutSignal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
	return fetcher(`${API_ORIGIN}${route}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			authorization: `Bearer ${credential}`,
			"content-type": "application/json",
		},
		...(body === undefined ? {} : { body }),
		redirect: "error",
		signal: requestSignal,
	});
}
async function responseJson(response: Response): Promise<unknown> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	if (!response.body) throw new Error("reply-empty");
	const reader = response.body.getReader();
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			size += next.value.byteLength;
			if (size > MAX_REPLY_BYTES) throw new Error("reply-too-large");
			chunks.push(next.value);
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
function wireInput(name: string, value: unknown): unknown {
	if (name !== "system_one" && name !== "system_one_batch") return value;
	if (!record(value) || Object.keys(value).length !== 1 || typeof value.requestJson !== "string") return null;
	try {
		return JSON.parse(value.requestJson);
	} catch {
		return null;
	}
}
interface InferenceExecution {
	readonly reply: Record<string, unknown>;
	readonly rateLimited: boolean;
	readonly cooldownMs: number;
}
async function executeInference(
	input: InferenceInput,
	credential: string,
	options?: { signal?: AbortSignal; env?: EnvironmentSource; fetcher?: typeof fetch },
): Promise<InferenceExecution> {
	if (options?.signal?.aborted) {
		return { reply: { outcome: "not-started", cause: "batch-interrupted" }, rateLimited: false, cooldownMs: 0 };
	}
	const env = options?.env ?? process.env;
	const sending = claimSend(env, input);
	if (sending === null) return { reply: { outcome: "refused", cause: "replay-blocked" }, rateLimited: false, cooldownMs: 0 };
	let requestId: string | null = null;
	let rateLimited = false;
	let cooldownMs = 0;
	try {
		const response = await http(
			"/v1/systemone",
			credential,
			JSON.stringify({
				model: input.model,
				state: input.state,
				questions: input.questions,
			}),
			options?.signal,
			options?.fetcher,
		);
		requestId = requestIdOf(response);
		if (!response.ok) {
			if (RATE_LIMIT_STATUSES.has(response.status)) {
				rateLimited = true;
				cooldownMs = retryAfterMs(response) ?? Math.min(DEFAULT_COOLDOWN_MS, HTTP_TIMEOUT_MS);
			}
			await response.body?.cancel();
			throw new Error("http-rejected");
		}
		const data = inferenceResponse(await responseJson(response), input, requestId);
		if (
			data !== null &&
			save(env, {
				...sending,
				status: "answered",
				requestId,
				usage: data.usage,
			})
		)
			return { reply: { outcome: "answered", ...data }, rateLimited: false, cooldownMs: 0 };
	} catch {
		/* A sent request can be billed even if no valid reply arrives. */
	}
	save(env, { ...sending, status: "unknown", requestId });
	return {
		reply: {
			outcome: "unknown",
			cause: "inference-outcome-unknown",
			runId: sending.runId,
			requestId,
		},
		rateLimited,
		cooldownMs,
	};
}
async function inference(input: unknown, credential: string): Promise<unknown> {
	if (!inferenceInput(input)) return { outcome: "refused", cause: "input-invalid" };
	return (await executeInference(input, credential)).reply;
}
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
// Respects 429/529 Retry-After without retrying any failed request: once rate
// limiting is observed, queued unsent requests serialize and wait out the
// bounded cooldown before claiming their send.
class RateLimitGate {
	private cooldownUntil = 0;
	private throttled = false;
	private serialTail: Promise<void> = Promise.resolve();

	noteRateLimit(cooldownMs: number): void {
		this.throttled = true;
		this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + cooldownMs);
	}

	private async waitCooldown(signal?: AbortSignal): Promise<boolean> {
		while (true) {
			if (signal?.aborted) return false;
			const remaining = this.cooldownUntil - Date.now();
			if (remaining <= 0) return true;
			const completed = await sleepAbortable(remaining, signal);
			if (!completed) return false;
		}
	}

	async acquire(signal?: AbortSignal): Promise<(() => void) | null> {
		if (!this.throttled) {
			return (await this.waitCooldown(signal)) ? () => undefined : null;
		}
		const previous = this.serialTail;
		let release: () => void = () => undefined;
		this.serialTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		if (!(await this.waitCooldown(signal))) {
			release();
			return null;
		}
		return release;
	}
}
export interface BatchExecutionOptions {
	readonly deadlineMs?: number;
	readonly concurrency?: number;
	readonly env?: EnvironmentSource;
	readonly fetcher?: typeof fetch;
}
export async function inferenceBatch(input: unknown, credential: string, options?: BatchExecutionOptions): Promise<unknown> {
	if (!batchInferenceInput(input) || hasDuplicateRequestKeys(input.requests)) return { outcome: "refused", cause: "input-invalid" };
	const env = options?.env ?? process.env;
	const items = input.requests;
	// Anchored before reservations: writing up to 500 receipts spends part of the same transport budget.
	const deadlineMs = options?.deadlineMs ?? Date.now() + Math.max(1_000, batchTimeoutMs(items.length, HTTP_TIMEOUT_MS) - BATCH_RETURN_MARGIN_MS);
	const results = new Array<Record<string, unknown>>(items.length);
	const pending: { index: number; item: InferenceInput }[] = [];
	for (const [index, entry] of items.entries()) {
		if (reserve(env, entry) !== null) {
			pending.push({ index, item: entry });
		} else {
			results[index] = { index, requestKey: entry.requestKey, outcome: "refused", cause: "ledger-reservation-refused" };
		}
	}
	if (pending.length === 0) return { outcome: "batch", results };
	const batchController = new AbortController();
	const remainingBudget = deadlineMs - Date.now();
	// A zero-delay timer fires after the workers' first sends, so an expired budget aborts here.
	if (remainingBudget <= 0) batchController.abort();
	const deadlineTimer = setTimeout(() => batchController.abort(), Math.max(0, remainingBudget));
	const gate = new RateLimitGate();
	let cursor = 0;
	const runWorker = async (): Promise<void> => {
		while (true) {
			const slot = cursor;
			cursor += 1;
			const entry = pending[slot];
			if (entry === undefined) return;
			const { index, item } = entry;
			if (batchController.signal.aborted) {
				results[index] = { index, requestKey: item.requestKey, outcome: "not-started", cause: "batch-interrupted" };
				continue;
			}
			const release = await gate.acquire(batchController.signal);
			if (release === null) {
				results[index] = { index, requestKey: item.requestKey, outcome: "not-started", cause: "batch-interrupted" };
				continue;
			}
			let executed: InferenceExecution;
			try {
				executed = await executeInference(item, credential, {
					signal: batchController.signal,
					env,
					...(options?.fetcher ? { fetcher: options.fetcher } : {}),
				});
			} finally {
				release();
			}
			if (executed.rateLimited) gate.noteRateLimit(executed.cooldownMs);
			results[index] = { index, requestKey: item.requestKey, ...executed.reply };
		}
	};
	try {
		const concurrency = Math.max(1, options?.concurrency ?? BATCH_CONCURRENCY);
		const workerCount = Math.min(concurrency, pending.length);
		await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	} finally {
		clearTimeout(deadlineTimer);
	}
	return { outcome: "batch", results };
}
async function tool(name: string, input: unknown, credential: string): Promise<unknown> {
	if (!operationInput(name, input)) return { outcome: "refused", cause: "input-invalid" };
	if (name === "system_one") return inference(input, credential);
	if (name === "system_one_batch") return inferenceBatch(input, credential);
	try {
		const response = await http("/v1/models", credential);
		if (!response.ok) {
			await response.body?.cancel();
			return { outcome: "refused", cause: "models-http-rejected" };
		}
		const models = modelsResponse(await responseJson(response));
		return models === null ? { outcome: "refused", cause: "models-reply-malformed" } : { outcome: "listed", models, requestId: requestIdOf(response) };
	} catch {
		return { outcome: "refused", cause: "models-unavailable" };
	}
}
type ProviderAuth = { ok: true; credential: string } | { ok: false; cause: CustodyFailure };
async function handle(line: string, auth: ProviderAuth): Promise<void> {
	let message: unknown;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}
	if (!record(message) || !(typeof message.id === "number" || typeof message.id === "string")) return;
	const reply = (result: unknown) => write({ jsonrpc: "2.0", id: message.id, result });
	if (message.method === "initialize") {
		reply({
			protocolVersion: record(message.params) ? message.params.protocolVersion : "2024-11-05",
			capabilities: { tools: {} },
			serverInfo: { name: "connectors-jev", version: "1" },
		});
		return;
	}
	if (message.method === "tools/list") {
		reply({ tools: WIRE_TOOL_SCHEMAS });
		return;
	}
	if (message.method !== "tools/call" || !record(message.params) || typeof message.params.name !== "string") {
		write({
			jsonrpc: "2.0",
			id: message.id,
			error: { code: -32601, message: "method-not-admitted" },
		});
		return;
	}
	const result = auth.ok
		? await tool(message.params.name, wireInput(message.params.name, message.params.arguments), auth.credential)
		: { outcome: "custody-refused", cause: auth.cause };
	reply({ content: [{ type: "text", text: JSON.stringify(result) }] });
}
export async function runProvider(argv: readonly string[]): Promise<void> {
	const preflight = argv.length === 1 && argv[0] === "--preflight";
	if (!preflight) proc.refuseArguments([...argv]);
	const item = contextItem(process.env);
	if (item === null) fail("context-invalid", "restart through connectors run jev", 2);
	const read = readCredential(item, process.env);
	if (preflight) {
		if (!read.ok) fail(read.cause, "JEV custody could not produce the credential", 3);
		return;
	}
	const decoder = new TextDecoder();
	let buffered = "";
	for await (const chunk of Bun.stdin.stream()) {
		buffered += decoder.decode(chunk, { stream: true });
		let newline = buffered.indexOf("\n");
		while (newline !== -1) {
			const line = buffered.slice(0, newline);
			buffered = buffered.slice(newline + 1);
			await handle(line, read);
			newline = buffered.indexOf("\n");
		}
	}
	if (buffered.trim() !== "") await handle(buffered, read);
}
