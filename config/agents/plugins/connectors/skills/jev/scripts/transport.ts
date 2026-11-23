// The JEV transport: one tools/call through the front door's
// selected MCPorter to the account server, whose stdio command is this
// adapter's Provider role. For single calls, the Provider's --preflight runs
// directly because MCPorter flattens a stdio child's startup refusal; for
// batches, the one serving Provider reads the key once and returns a closed
// custody-refused payload before any ledger reservation if custody fails.
import path from "node:path";
import type { ExecutionCapabilities } from "../../../bin/adapters/contract.ts";
import { deliveredRepair } from "../../../bin/delivered-credential.ts";
import { MCPORTER_REPAIR_ACTION } from "../../../bin/mcporter-custody.ts";
import { stagePrivateInput } from "../../../bin/private-input.ts";
import { ownedDirectory, stateRoot } from "../../../bin/private-state.ts";
import { planDispatcherRoute } from "../../../bin/provider-route.ts";
import { type EnvironmentSource, INTERNAL_INVOCATION_CONTEXT_ENV, safeEnvironment } from "../../../bin/safe-environment.ts";
import { type BatchInferenceInput, batchTimeoutMs, MAX_BATCH_INPUT_BYTES, record } from "./catalogue.ts";
import { accountContext, itemHandoff, OP_SETUP_REPAIR, SERVICE_TOKEN_HANDOFF } from "./custody/index.ts";
import { HTTP_TIMEOUT_MS } from "./endpoint.ts";

const SERVER = "jev";
const CALL_TIMEOUT_MS = "60000";
const PROVIDER_FAILURE = /^jev-provider:error:([a-z-]+):/m;
const CUSTODY_REPAIR = "JEV custody could not produce the credential; run connectors auth check jev";
const PRIVATE_INPUT_REPAIR = "Restore private Connectors input staging, then submit the same intended request";
const CUSTODY_FAILURES = new Set([
	"op-unavailable",
	"service-token-missing",
	"service-token-unavailable",
	"item-missing",
	"credential-unavailable",
	"credential-invalid",
	"credential-not-delivered",
	"receiver-invalid",
]);

export function isCustodyFailure(value: unknown): value is string {
	return typeof value === "string" && CUSTODY_FAILURES.has(value);
}

// unsent: refused or failed before MCPorter started, so nothing left.
// sent: MCPorter ran and the request may have reached the Provider.
export type CallResult =
	| { ok: true; data: unknown }
	| { ok: false; sent: false; cause: string; repair: string }
	| {
			ok: false;
			sent: true;
			cause: "transport-failed" | "tool-error" | "reply-malformed";
	  };
export type Unsent = Extract<CallResult, { sent: false }>;
export type SentResult = Exclude<CallResult, Unsent>;

export function preflightRepair(code: string, item: string): string {
	const delivered = deliveredRepair(code, "JEV", "jev", item);
	if (delivered !== null) return delivered;
	switch (code) {
		case "op-unavailable":
			return OP_SETUP_REPAIR;
		case "service-token-missing":
			return SERVICE_TOKEN_HANDOFF;
		case "item-missing":
			return itemHandoff(item);
		default:
			return CUSTODY_REPAIR;
	}
}

// The Provider's readiness, run with exactly the environment the route gives
// it. null when ready.
export function providerPreflight(env: EnvironmentSource, item: string, capabilities: ExecutionCapabilities): { cause: string; repair: string } | null {
	const run = Bun.spawnSync([...capabilities.internalCommand("provider"), "--preflight"], {
		env: {
			...safeEnvironment(env),
			[INTERNAL_INVOCATION_CONTEXT_ENV]: accountContext(item),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (run.exitCode === 0 && run.stdout.length === 0 && run.stderr.length === 0) return null;
	const code = PROVIDER_FAILURE.exec(run.stderr.toString())?.[1] ?? "provider-unready";
	return { cause: code, repair: preflightRepair(code, item) };
}

// MCPorter 0.14.0 exits 1 on a tool result with isError and still prints
// that result; any other non-zero exit prints its own offline or error
// report, so the Provider's reply never arrived (observed 2026-09-26).
function parseReply(exitCode: number, stdout: string): SentResult {
	let data: unknown;
	try {
		data = JSON.parse(stdout);
	} catch {
		return {
			ok: false,
			sent: true,
			cause: exitCode === 0 ? "reply-malformed" : "transport-failed",
		};
	}
	if (record(data) && data.isError === true) return { ok: false, sent: true, cause: "tool-error" };
	return exitCode === 0 ? { ok: true, data } : { ok: false, sent: true, cause: "transport-failed" };
}

export interface AccountCaller {
	// The route, the Provider preflight, and MCPorter selection: nothing leaves.
	prepare(tool: string, args: Readonly<Record<string, unknown>>): Promise<{ ok: true; send(): SentResult; dispose(): void } | Unsent>;
	// Readiness for a batch run before per-item ledger reservations are created.
	prepareBatch(): Promise<{ ok: true; send(args: BatchInferenceInput): SentResult | Unsent } | Unsent>;
}

function spawnMcporter(mcporter: string, plan: ReturnType<typeof planDispatcherRoute>): SentResult {
	try {
		const run = Bun.spawnSync([mcporter, ...plan.argv], {
			env: plan.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		return parseReply(run.exitCode, run.stdout.toString());
	} catch {
		return { ok: false, sent: true, cause: "transport-failed" };
	}
}

export function accountCaller(env: EnvironmentSource, skillsRoot: string, item: string, capabilities: ExecutionCapabilities): AccountCaller {
	const checkReady = async (tool: string): Promise<{ ok: true; mcporter: string; basePlan: ReturnType<typeof planDispatcherRoute> } | Unsent> => {
		let basePlan: ReturnType<typeof planDispatcherRoute>;
		try {
			basePlan = planDispatcherRoute(
				["jev", "--provider", SERVER, "--", "call", tool, "--args", "{}", "--output", "json", "--timeout", CALL_TIMEOUT_MS],
				skillsRoot,
				safeEnvironment(env),
				accountContext(item),
			);
		} catch {
			return {
				ok: false,
				sent: false,
				cause: "route-invalid",
				repair: "Restore skills/jev/config/mcporter.json to the packaged account entry",
			};
		}
		const unready = providerPreflight(env, item, capabilities);
		if (unready) return { ok: false, sent: false, ...unready };
		const mcporter = await capabilities.selectMcporter();
		if (mcporter === null)
			return {
				ok: false,
				sent: false,
				cause: "mcporter-unselected",
				repair: MCPORTER_REPAIR_ACTION,
			};
		return { ok: true, mcporter, basePlan };
	};

	const prepare: AccountCaller["prepare"] = async (tool, args) => {
		const ready = await checkReady(tool);
		if (!ready.ok) return ready;
		let plan = ready.basePlan;
		const staged = tool === "system_one" ? stagePrivateInput(env, args) : null;
		if (tool === "system_one" && staged === null) return { ok: false, sent: false, cause: "private-input-unavailable", repair: PRIVATE_INPUT_REPAIR };
		if (staged) {
			try {
				plan = planDispatcherRoute(
					["jev", "--provider", SERVER, "--", "call", tool, `requestJson=@${staged.file}`, "--no-coerce", "--output", "json", "--timeout", CALL_TIMEOUT_MS],
					skillsRoot,
					safeEnvironment(env),
					accountContext(item),
					{ name: "requestJson", file: staged.file },
				);
			} catch {
				staged.dispose();
				return { ok: false, sent: false, cause: "route-invalid", repair: "Restore the packaged JEV registry" };
			}
		}
		return {
			ok: true,
			dispose() {
				staged?.dispose();
			},
			send() {
				try {
					return spawnMcporter(ready.mcporter, plan);
				} finally {
					staged?.dispose();
				}
			},
		};
	};

	const prepareBatch: AccountCaller["prepareBatch"] = async () => {
		try {
			planDispatcherRoute(
				["jev", "--provider", SERVER, "--", "call", "system_one_batch", "--args", "{}", "--output", "json", "--timeout", CALL_TIMEOUT_MS],
				skillsRoot,
				safeEnvironment(env),
				accountContext(item),
			);
		} catch {
			return {
				ok: false,
				sent: false,
				cause: "route-invalid",
				repair: "Restore skills/jev/config/mcporter.json to the packaged account entry",
			};
		}
		if (!ownedDirectory(path.join(stateRoot(env), "connectors", "private-input")).ok) {
			return { ok: false, sent: false, cause: "private-input-unavailable", repair: PRIVATE_INPUT_REPAIR };
		}
		const mcporter = await capabilities.selectMcporter();
		if (mcporter === null) {
			return {
				ok: false,
				sent: false,
				cause: "mcporter-unselected",
				repair: MCPORTER_REPAIR_ACTION,
			};
		}
		return {
			ok: true,
			send(args) {
				const staged = stagePrivateInput(env, { requests: args.requests }, MAX_BATCH_INPUT_BYTES);
				if (staged === null) return { ok: false, sent: false, cause: "private-input-unavailable", repair: PRIVATE_INPUT_REPAIR };
				let plan: ReturnType<typeof planDispatcherRoute>;
				try {
					plan = planDispatcherRoute(
						["jev", "--provider", SERVER, "--", "call", "system_one_batch", `requestJson=@${staged.file}`, "--no-coerce", "--output", "json", "--timeout", String(batchTimeoutMs(args.requests.length, HTTP_TIMEOUT_MS))],
						skillsRoot,
						safeEnvironment(env),
						accountContext(item),
						{ name: "requestJson", file: staged.file, maxBytes: MAX_BATCH_INPUT_BYTES },
					);
				} catch {
					staged.dispose();
					return { ok: false, sent: false, cause: "route-invalid", repair: "Restore the packaged JEV registry" };
				}
				try {
					return spawnMcporter(mcporter, plan);
				} finally {
					staged.dispose();
				}
			},
		};
	};

	return { prepare, prepareBatch };
}
