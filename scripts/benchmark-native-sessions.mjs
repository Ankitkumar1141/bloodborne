#!/usr/bin/env node
// Measures how the native Blood port's memory and time grow with the length of a session.
// Usage: node scripts/benchmark-native-sessions.mjs [--base BIN] [--runs N] [--sizes 0.1,4,13,115] [--shapes many,few] [--same] [--write]
//   --base BIN   Also measure this binary, interleaved with the other one.
//   --runs N     Timed runs per session and binary, after one warmup (default 10).
//   --sizes L    Session sizes in MB.
//   --shapes L   many: small entries. few: large tool results and pictures.
//   --same       Instead of measuring, check that both binaries print the same for the same input.
//   --write      Also write artifacts/verify/native-session-benchmark.md.
// BLOODBORNE_BIN chooses the binary to measure (default blood/out/bloodborne). Linux only: memory comes from /proc.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reportPath = join(root, "artifacts/verify/native-session-benchmark.md");
// Each of these commands is one engine job, which ends in a status report.
const JOBS = 20;
const MB = 1_000_000;
const MIB = 1024 * 1024;

const { values: options } = parseArgs({
	options: {
		base: { type: "string" },
		runs: { type: "string", default: "10" },
		sizes: { type: "string", default: "0.1,4,13,115" },
		shapes: { type: "string", default: "many,few" },
		same: { type: "boolean", default: false },
		write: { type: "boolean", default: false },
	},
});
const runs = Number(options.runs);
assert(Number.isInteger(runs) && runs > 0, `--runs must be a positive integer, got ${options.runs}`);
const subjects = [{ name: "current", bin: resolve(process.env.BLOODBORNE_BIN ?? join(root, "blood/out/bloodborne")) }];
if (options.base) subjects.unshift({ name: "base", bin: resolve(options.base) });

const scratch = mkdtempSync(join(tmpdir(), "native-session-benchmark-"));
const home = join(scratch, "home");
const cwd = join(scratch, "cwd");
mkdirSync(home);
mkdirSync(cwd);
const env = { HOME: home, PATH: "/usr/bin:/bin", PI_OFFLINE: "1", ANTHROPIC_API_KEY: "benchmark" };
try {
	const sessions = [];
	for (const shape of options.shapes.split(",")) {
		for (const size of options.sizes.split(",")) sessions.push(writeSession(shape, Number(size)));
	}
	if (options.same) {
		assert(options.base, "--same needs --base");
		for (const session of sessions) await compare(session);
		sameOutput("--list-models", (bin) => cli(bin, ["--list-models"]));
		console.log("same: every output matches");
	} else {
		const table = await measure(sessions);
		console.log(table);
		if (options.write) writeFileSync(reportPath, report(table));
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

/** Writes a version 3 session of about `size` MB. The same arguments always give the same file. */
function writeSession(shape, size) {
	const path = join(scratch, `${shape}-${size}.jsonl`);
	const fd = openSync(path, "w");
	let written = 0;
	const put = (record) => {
		written += writeSync(fd, `${JSON.stringify(record)}\n`);
	};
	put({ type: "session", version: 3, id: `bench-${shape}-${size}`, timestamp: "2026-01-01T00:00:00.000Z", cwd });
	let parent = null;
	let count = 0;
	const add = (type, body) => {
		const id = (++count).toString(16).padStart(8, "0");
		put({ type, id, parentId: parent, timestamp: "2026-01-01T00:00:00.000Z", ...body });
		parent = id;
	};
	const words = "The hunter reads `src/lantern.blood` and finds **two** faults: é, 漢字 and a \"quoted\" path.\n";
	const picture = Buffer.alloc(300_000, "lantern").toString("base64");
	const longOutput = words.repeat(500);
	for (let turn = 0; written < size * MB; turn++) {
		const message = (body) => add("message", { message: { ...body, timestamp: 1767225600000 + turn } });
		message({ role: "user", content: [{ type: "text", text: `Turn ${turn}. ${words}` }] });
		const usage = { input: 100 + turn, output: 50, cacheRead: 1000, cacheWrite: 10, totalTokens: 1160 + turn, cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 } };
		const call = { type: "toolCall", id: `call-${turn}`, name: "read", arguments: { path: `src/${turn}.blood` } };
		const head = { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-5-6" };
		message({ ...head, content: [{ type: "text", text: words.repeat(3) }, call], usage, stopReason: "toolUse" });
		const content = [{ type: "text", text: shape === "few" ? longOutput : words.repeat(8) }];
		if (shape === "few" && turn % 4 === 0) content.push({ type: "image", data: picture, mimeType: "image/png" });
		message({ role: "toolResult", toolCallId: call.id, toolName: "read", content, isError: false });
		message({ ...head, content: [{ type: "text", text: words.repeat(4) }], usage, stopReason: "stop" });
		if (turn % 25 === 24) add("thinking_level_change", { thinkingLevel: turn % 2 ? "high" : "low" });
	}
	closeSync(fd);
	return { path, name: `${shape} ${size} MB`, bytes: statSync(path).size };
}

/**
 * One RPC run: sends `requests`, waits for as many answers and reads the peak memory. Then it sends `last` without waiting
 * for answers and closes stdin. `restMs` is the time from there to the exit, which comes after every command has run.
 */
async function rpc(bin, path, requests, last = []) {
	const start = performance.now();
	const child = spawn(bin, ["--mode", "rpc", "--session", path], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
	const exit = new Promise((done, fail) => child.once("error", fail).once("close", done));
	child.stdin.write(requests.map((request, id) => `${JSON.stringify({ ...request, id: String(id) })}\n`).join(""));
	const answers = [];
	let openMs = 0;
	let peak = 0;
	let closedAt = 0;
	for await (const line of createInterface({ input: child.stdout })) {
		const record = JSON.parse(line);
		if (record.type !== "response") continue;
		assert(record.success, `${bin}: ${line.slice(0, 300)}`);
		if (closedAt > 0) continue;
		if (answers.push(record) === 1) openMs = performance.now() - start;
		if (answers.length < requests.length) continue;
		peak = Number(readFileSync(`/proc/${child.pid}/status`, "utf8").match(/VmHWM:\s+(\d+)/)[1]) * 1024;
		closedAt = performance.now();
		child.stdin.end(last.map((request) => `${JSON.stringify(request)}\n`).join(""));
	}
	assert.equal(await exit, 0, `${bin} failed on ${path}`);
	assert.equal(answers.length, requests.length);
	return { answers, openMs, peak, restMs: performance.now() - closedAt };
}

async function measure(sessions) {
	const state = { type: "get_state" };
	const jobs = Array.from({ length: JOBS }, (_, n) => ({ type: "set_auto_compaction", enabled: n % 2 === 1 }));
	const rows = [];
	for (const session of [null, ...sessions]) {
		const samples = new Map(subjects.map(({ name }) => [name, { open: [], peak: [], job: [] }]));
		for (let round = 0; round <= runs; round++) {
			for (const { name, bin } of round % 2 === 0 ? subjects : subjects.toReversed()) {
				const into = samples.get(name);
				if (!session) {
					const start = performance.now();
					cli(bin, ["--list-models"]);
					if (round > 0) into.open.push(performance.now() - start);
					continue;
				}
				const opened = await rpc(bin, session.path, [state]);
				const worked = await rpc(bin, session.path, [state], jobs);
				if (round === 0) continue;
				into.open.push(opened.openMs);
				into.peak.push(opened.peak);
				into.job.push((worked.restMs - opened.restMs) / JOBS);
			}
		}
		for (const { name } of subjects) {
			const { open, peak, job } = samples.get(name);
			if (!session) {
				rows.push(`| \`--list-models\` | ${name} | ${median(open).toFixed(1)} | | | |`);
				continue;
			}
			const mib = median(peak) / MIB;
			const ratio = median(peak) / session.bytes;
			rows.push(`| ${session.name} | ${name} | ${median(open).toFixed(1)} | ${mib.toFixed(0)} | ${ratio.toFixed(1)}x | ${median(job).toFixed(3)} |`);
		}
	}
	return ["| Session | Binary | Open (ms) | Peak RSS (MiB) | Peak / file | Engine job (ms) |", "| --- | --- | ---: | ---: | ---: | ---: |", ...rows].join("\n");
}

async function compare({ path, name }) {
	sameOutput(`--export ${name}`, (bin) => {
		const page = join(scratch, "page.html");
		cli(bin, ["--export", path, page]);
		return readFileSync(page, "utf8");
	});
	const seen = [];
	for (const { bin } of subjects) {
		const { answers } = await rpc(bin, path, [{ type: "get_state" }, { type: "get_messages" }, { type: "get_session_stats" }]);
		seen.push(answers.map((answer) => JSON.stringify(answer)));
	}
	for (const at of seen[0].keys()) assert(seen[0][at] === seen[1][at], `rpc ${name}: answer ${at} differs`);
}

function sameOutput(what, produce) {
	const [base, current] = subjects.map(({ bin }) => produce(bin));
	assert(base === current, `${what}: output differs`);
}

function cli(bin, args) {
	const { status, stdout, stderr } = spawnSync(bin, args, { cwd, env, encoding: "utf8", maxBuffer: 1024 * MIB });
	assert.equal(status, 0, `${bin} ${args.join(" ")}: ${stderr}`);
	return stdout;
}

function median(values) {
	const sorted = values.toSorted((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function report(table) {
	return `# Native Blood port: cost by session length

Generated by \`node scripts/benchmark-native-sessions.mjs${options.base ? " --base <earlier binary>" : ""} --runs ${runs} --write\`.

${table}

- Medians of ${runs} runs after one warmup, with the binaries interleaved. The sessions are synthetic and the same on every run.
- Open is the time from process start to the first RPC answer. Peak RSS is \`VmHWM\` at that point.
- Engine job is what ${JOBS} \`set_auto_compaction\` commands add to the time from the open session to the exit, divided by ${JOBS}. Each ends in a status report.
`;
}
