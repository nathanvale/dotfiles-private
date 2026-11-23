import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
// connectors-test-jev-endpoint-fake: substituted only in the verified test copy.
const root = path.dirname(process.env.HOME ?? "/nonexistent");
const timeoutFile = path.join(root, "jev-http-timeout");
const concurrencyFile = path.join(root, "jev-batch-concurrency");
export const API_ORIGIN = readFileSync(path.join(root, "jev-endpoint"), "utf8").trim();
export const HTTP_TIMEOUT_MS = existsSync(timeoutFile) ? Number(readFileSync(timeoutFile, "utf8")) : 30_000;
export const BATCH_CONCURRENCY = existsSync(concurrencyFile) ? Number(readFileSync(concurrencyFile, "utf8")) : 4;
export const fetchApi: typeof fetch = fetch;
