import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import registry from "./config/mcporter.json";
import type { Adapter, AdapterRefusal, Executed, ExecutionCapabilities, Prepared, SchemaRequest } from "../../bin/adapters/contract.ts";
import { accountCustodyMode } from "../../bin/credential-item.ts";
import { MAX_PRIVATE_INPUT_BYTES } from "../../bin/private-input.ts";
import type { EnvironmentSource } from "../../bin/safe-environment.ts";
import { batchInferenceInput, hasDuplicateRequestKeys, type InferenceInput, inferenceInput, MAX_BATCH_INPUT_BYTES, operationInput, record, TOOLS, TOOL_SCHEMAS } from "./scripts/catalogue.ts";
import { configureAccount, CREDENTIAL_VAULT, isItemId, ITEM_ID_REPAIR, registeredAccount } from "./scripts/custody/index.ts";
import { payloadDigest, receipt, receipts, reserve, runId, validRunId } from "./scripts/ledger.ts";
import { runProvider } from "./scripts/provider.ts";
import { accountCaller, isCustodyFailure, preflightRepair, providerPreflight } from "./scripts/transport.ts";
const REPAIR = "Inspect connectors recover jev; uncertain paid inference is never replayed automatically or unlocked";
// Receipts are metadata only: an answer whose batch reply was lost cannot be returned later.
const RESEND_REPAIR =
	"TypeSafe answered and billed this request, but the reply was lost and the answer was not kept; to get an answer, resend this one item under a new requestKey as a deliberate second paid request";
const LOST_ANSWER_REPAIR = `Rows with outcome answered-not-retained were answered and billed but carry no answer; resend each such item under a new requestKey as a deliberate second paid request. For any other row: ${REPAIR}`;
function refused(kind: AdapterRefusal["kind"], connectorCause: string, repair = REPAIR, data?: Record<string, unknown>): Prepared {
	return { kind: "refused", refusal: { kind, connectorCause, repair, ...(data ? { data } : {}) } };
}
function account(request: SchemaRequest, step: (item: string, capabilities: ExecutionCapabilities) => Promise<Executed>): Prepared {
	const registered = registeredAccount(request.env);
	return registered.ok
		? {
				kind: "execute",
				execute: (capabilities) => step(registered.item, capabilities),
			}
		: refused("domain", registered.cause, registered.repair);
}
function resultData(value: unknown): Record<string, unknown> | null {
	if (!record(value)) return null;
	if (typeof value.outcome === "string") return value;
	if (!Array.isArray(value.content)) return null;
	const [content] = value.content;
	if (!record(content) || content.type !== "text" || typeof content.text !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(content.text);
		return record(parsed) ? parsed : null;
	} catch {
		return null;
	}
}
interface BatchCounts {
	readonly total: number;
	readonly answered: number;
	readonly answeredNotRetained: number;
	readonly noCall: number;
	readonly unknown: number;
	readonly notStarted: number;
	readonly refused: number;
}
function countBatch(results: readonly Record<string, unknown>[]): BatchCounts {
	let answered = 0;
	let answeredNotRetained = 0;
	let noCall = 0;
	let unknown = 0;
	let notStarted = 0;
	let refusedCount = 0;
	for (const entry of results) {
		if (entry.outcome === "answered") answered += 1;
		else if (entry.outcome === "answered-not-retained") answeredNotRetained += 1;
		else if (entry.outcome === "no-call") noCall += 1;
		else if (entry.outcome === "not-started") notStarted += 1;
		else if (entry.outcome === "refused") refusedCount += 1;
		else unknown += 1;
	}
	return { total: results.length, answered, answeredNotRetained, noCall, unknown, notStarted, refused: refusedCount };
}
function batchRefusalCause(results: readonly Record<string, unknown>[]): string {
	const causes = results.filter((entry) => entry.outcome === "refused").map((entry) => entry.cause);
	if (causes.includes("inference-replay-blocked")) return "inference-replay-blocked";
	if (causes.includes("request-key-mismatch")) return "request-key-mismatch";
	return "ledger-reservation-refused";
}
function classifyExisting(env: EnvironmentSource, input: InferenceInput, index: number): Record<string, unknown> | null {
	const id = runId(input.requestKey);
	const existing = receipt(env, id);
	if (existing === null) return null;
	if (existing.digest !== payloadDigest(input)) {
		return { index, requestKey: input.requestKey, runId: id, outcome: "refused", cause: "request-key-mismatch" };
	}
	if (existing.status !== "answered") {
		return { index, requestKey: input.requestKey, runId: id, outcome: "refused", cause: "inference-replay-blocked", receipt: existing };
	}
	return { index, requestKey: input.requestKey, runId: id, outcome: "no-call", noCall: true, receipt: existing, resultNotRetained: true };
}
function providerBatchMap(data: Record<string, unknown> | null): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>();
	if (!data || data.outcome !== "batch" || !Array.isArray(data.results)) return map;
	for (const entry of data.results) {
		if (record(entry) && typeof entry.requestKey === "string") map.set(entry.requestKey, entry);
	}
	return map;
}
function reconcileBatchItem(
	env: EnvironmentSource,
	entry: { index: number; input: InferenceInput },
	providerItem: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const id = runId(entry.input.requestKey);
	if (providerItem?.outcome === "refused" && providerItem.cause === "ledger-reservation-refused") {
		return (
			classifyExisting(env, entry.input, entry.index) ?? {
				index: entry.index,
				requestKey: entry.input.requestKey,
				runId: id,
				outcome: "refused",
				cause: "ledger-reservation-refused",
			}
		);
	}
	const current = receipt(env, id);
	if (current?.status === "answered") {
		if (providerItem?.outcome === "answered") {
			return {
				index: entry.index,
				requestKey: entry.input.requestKey,
				runId: id,
				outcome: "answered",
				model: providerItem.model,
				answers: providerItem.answers,
				usage: providerItem.usage,
				requestId: providerItem.requestId ?? null,
			};
		}
		return {
			index: entry.index,
			requestKey: entry.input.requestKey,
			runId: id,
			outcome: "answered-not-retained",
			resultNotRetained: true,
			repairAction: RESEND_REPAIR,
			model: current.model,
			usage: current.usage,
			requestId: current.requestId,
			receipt: current,
		};
	}
	if (current === null || current.status === "reserved") {
		return {
			index: entry.index,
			requestKey: entry.input.requestKey,
			runId: id,
			outcome: "not-started",
			cause: "batch-interrupted",
			...(current ? { receipt: current } : {}),
		};
	}
	return {
		index: entry.index,
		requestKey: entry.input.requestKey,
		runId: id,
		outcome: "unknown",
		cause: "inference-outcome-unknown",
		requestId: current.requestId,
		receipt: current,
	};
}
function runBatch(request: SchemaRequest, input: Readonly<Record<string, unknown>>): Prepared {
	if (!batchInferenceInput(input)) {
		return refused(
			"schema",
			"input-invalid",
			"Use connectors schema jev; system_one_batch requires requests (1 to 500 valid system_one items), within 8 MiB total, 256 KiB per request and 64 nesting levels",
		);
	}
	if (hasDuplicateRequestKeys(input.requests)) {
		return refused("schema", "duplicate-request-key", "Use a distinct requestKey for each request in a batch");
	}
	const results = new Array<Record<string, unknown>>(input.requests.length);
	const candidates: { index: number; input: InferenceInput }[] = [];
	for (const [index, entry] of input.requests.entries()) {
		const resolved = classifyExisting(request.env, entry, index);
		if (resolved !== null) results[index] = resolved;
		else candidates.push({ index, input: entry });
	}
	if (candidates.length === 0) {
		const counts = countBatch(results);
		return counts.refused === 0
			? { kind: "inspected", data: { noCall: true, outcome: "no-call", results, counts } }
			: refused("domain", batchRefusalCause(results), REPAIR, { outcome: "refused", results, counts });
	}
	return account(request, async (item, capabilities) => {
		const caller = accountCaller(request.env, request.skillsRoot, item, capabilities);
		const ready = await caller.prepareBatch();
		if (!ready.ok) return { kind: "refused", refusal: { kind: "domain", connectorCause: ready.cause, repair: ready.repair } };
		const sent = ready.send({ requests: candidates.map((entry) => entry.input) });
		if (!sent.ok && !sent.sent) {
			return { kind: "refused", refusal: { kind: "domain", connectorCause: sent.cause, repair: sent.repair } };
		}
		const data = sent.ok ? resultData(sent.data) : null;
		if (
			data?.outcome === "custody-refused" &&
			isCustodyFailure(data.cause) &&
			candidates.every((entry) => receipt(request.env, runId(entry.input.requestKey)) === null)
		) {
			return { kind: "refused", refusal: { kind: "domain", connectorCause: data.cause, repair: preflightRepair(data.cause, item) } };
		}
		const providerItems = providerBatchMap(data);
		for (const entry of candidates) {
			results[entry.index] = reconcileBatchItem(request.env, entry, providerItems.get(entry.input.requestKey));
		}
		return batchExecuted(sent.ok, results);
	});
}
function batchExecuted(sentOk: boolean, results: Record<string, unknown>[]): Executed {
	const counts = countBatch(results);
	if (sentOk && counts.answered === 0 && counts.answeredNotRetained === 0 && counts.unknown === 0 && counts.notStarted === 0) {
		return counts.refused === 0
			? { kind: "success", data: { noCall: true, outcome: "no-call", results, counts } }
			: { kind: "refused", refusal: { kind: "domain", connectorCause: batchRefusalCause(results), repair: REPAIR, data: { outcome: "refused", results, counts } } };
	}
	if (sentOk && counts.answeredNotRetained === 0 && counts.unknown === 0 && counts.notStarted === 0 && counts.refused === 0) {
		return { kind: "inference-completed", data: { outcome: "completed", results, counts } };
	}
	return { kind: "inference-unknown", data: { outcome: "unknown", results, counts }, repair: counts.answeredNotRetained > 0 ? LOST_ANSWER_REPAIR : REPAIR };
}
function run(request: SchemaRequest, operation: string, input: Readonly<Record<string, unknown>>): Prepared {
	if (!TOOLS.some((name) => name === operation)) return refused("operation-unknown", "operation-not-allowed", "Use list_models, system_one or system_one_batch");
	if (operation === "system_one_batch") return runBatch(request, input);
	if (!operationInput(operation, input))
		return refused(
			"schema",
			"input-invalid",
			"Use connectors schema jev; system_one requires requestKey, a pinned model, state and choice/noul questions, within 256 KiB and 64 nesting levels",
		);
	if (inferenceInput(input)) {
		const existing = receipt(request.env, runId(input.requestKey));
		if (existing) {
			if (existing.digest !== payloadDigest(input)) return refused("domain", "request-key-mismatch");
			if (existing.status !== "answered") return refused("domain", "inference-replay-blocked");
			return {
				kind: "inspected",
				data: { noCall: true, receipt: existing, resultNotRetained: true },
			};
		}
	}
	return account(request, async (item, capabilities) => {
		const caller = accountCaller(request.env, request.skillsRoot, item, capabilities);
		const ready = await caller.prepare(operation, input);
		if (!ready.ok)
			return {
				kind: "refused",
				refusal: {
					kind: "domain",
					connectorCause: ready.cause,
					repair: ready.repair,
				},
			};
		if (!inferenceInput(input)) {
			const sent = ready.send();
			const data = sent.ok ? resultData(sent.data) : null;
			return data?.outcome === "listed"
				? { kind: "success", data }
				: {
						kind: "failed",
						connectorCause: "models-call-failed",
						repair: "Check connectors auth check jev, then retry list_models",
					};
		}
		const reserved = reserve(request.env, input);
		if (reserved === null) {
			ready.dispose();
			return {
				kind: "refused",
				refusal: {
					kind: "domain",
					connectorCause: "ledger-reservation-refused",
					repair: REPAIR,
				},
			};
		}
		const sent = ready.send();
		const current = receipt(request.env, reserved.runId);
		const data = sent.ok ? resultData(sent.data) : null;
		if (data?.outcome === "answered" && current?.status === "answered")
			return {
				kind: "inference-completed",
				data: { ...data, runId: reserved.runId },
			};
		return {
			kind: "inference-unknown",
			data: { runId: reserved.runId, receipt: current ?? reserved },
			repair: REPAIR,
		};
	});
}
export const jevAdapter: Adapter = {
	id: "jev",
	privateInput: "staged",
	privateInputMaxBytes(operation) {
		return operation === "system_one_batch" ? MAX_BATCH_INPUT_BYTES : MAX_PRIVATE_INPUT_BYTES;
	},
	prepare(request) {
        try {
            const actual: unknown = JSON.parse(readFileSync(path.join(request.skillsRoot, "jev/config/mcporter.json"), "utf8"));
            const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
            if (hash(actual) !== hash(registry)) return refused("domain", "registry-invalid", "Restore the exact packaged JEV registry");
        } catch { return refused("domain", "registry-invalid", "Restore the exact packaged JEV registry"); }
		const { action } = request;
		if (action.kind === "run") return run(request, action.operation, action.input ?? {});
		if (action.verb === "configure") {
			const input = action.input;
			if (!input || Object.keys(input).join(",") !== "item" || !isItemId(input.item)) return refused("schema", "item-reference-invalid", ITEM_ID_REPAIR);
			const item = input.item;
			return {
				kind: "execute",
				async execute() {
					const configured = configureAccount(item, request.env);
					if (configured.kind === "refused")
						return {
							kind: "refused",
							refusal: {
								kind: "domain",
								connectorCause: configured.cause,
								repair: configured.repair,
							},
						};
					const data = {
						vault: CREDENTIAL_VAULT,
						item,
						nextStep: "connectors auth check jev",
					};
					return configured.kind === "published" ? { kind: "recorded", effect: "custody-registration", data } : { kind: "success", data };
				},
			};
		}
		if (action.verb === "status") {
			const registered = registeredAccount(request.env);
			return registered.ok
				? {
						kind: "inspected",
						data: {
							registration: "registered",
							vault: CREDENTIAL_VAULT,
							item: registered.item,
						},
					}
				: registered.cause === "account-unregistered"
					? {
							kind: "inspected",
							data: { registration: "absent", nextStep: registered.repair },
						}
					: refused("domain", registered.cause, registered.repair);
		}
		if (action.verb === "check")
			return account(request, async (item, capabilities) => {
				const unready = providerPreflight(request.env, item, capabilities);
				return unready
					? {
							kind: "refused",
							refusal: {
								kind: "domain",
								connectorCause: unready.cause,
								repair: unready.repair,
							},
						}
					: {
							kind: "success",
							data: { custodyChecked: true, authenticated: false },
						};
			});
		return refused("verb-unsupported", "auth-verb-unsupported", "JEV supports auth configure, status and check");
	},
	prepareSchema() {
		return {
			kind: "inspected",
			data: {
				schemaSource: "packaged-declaration",
				tools: TOOL_SCHEMAS,
				liveSchemaQualified: false,
			},
		};
	},
	prepareRecover(request) {
		if (request.recovery.kind !== "inspect") return refused("usage", "inference-inspect-only", REPAIR);
		if (request.runId !== null && !validRunId(request.runId)) return refused("usage", "run-invalid");
		const found = request.runId === null ? receipts(request.env) : receipt(request.env, request.runId);
		return found === null
			? refused("domain", "ledger-unavailable")
			: {
					kind: "inspected",
					data: {
						receipts: Array.isArray(found) ? found : [found],
						remoteOutcomeResolved: false,
						replayPermitted: false,
					},
				};
	},
	resolveCustody(request) {
		const registered = registeredAccount(request.env);
		if (registered.ok)
			return {
				kind: "resolved",
				effective: {
					mode: accountCustodyMode(),
					source: "plugin-state:registration",
				},
				notYetEffective: null,
				subject: null,
			};
		return registered.cause === "registration-invalid"
			? {
					kind: "refused",
					refusal: {
						kind: "domain",
						connectorCause: registered.cause,
						repair: registered.repair,
					},
				}
			: {
					kind: "resolved",
					effective: null,
					notYetEffective: {
						mode: accountCustodyMode(),
						source: "plugin-state:registration-absent",
					},
					subject: null,
				};
	},
	internalRoles: { provider: { run: runProvider } },
};
