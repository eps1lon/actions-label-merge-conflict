// Black-box harness: runs the built action (dist/index.js) against a local
// mock of the GitHub API. No network, no real repository is touched.
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DIST = path.join(__dirname, "..", "dist", "index.js");

/**
 * @param {Partial<{number: number, mergeable: string, labels: string[], title: string}>} overrides
 */
function pr(overrides = {}) {
	const { labels = [], ...rest } = overrides;
	return {
		number: 1,
		mergeable: "MERGEABLE",
		title: "a pull request",
		permalink: "https://example.test/pull/1",
		updatedAt: "2026-01-01T00:00:00Z",
		...rest,
		labels: { nodes: labels.map((name) => ({ name })) },
	};
}

/**
 * @param {(variables: any, call: number) => {nodes: any[], endCursor?: string|null, hasNextPage?: boolean}} onGraphql
 * @param {(req: {method: string, url: string}) => {status: number, message: string} | undefined} [onRest]
 *   return a value to make a REST call fail with that status
 */
async function startMock(onGraphql, onRest) {
	const requests = [];
	let graphqlCalls = 0;
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			if (req.url.endsWith("/graphql")) {
				const { variables } = JSON.parse(body);
				const page = onGraphql(variables, graphqlCalls++);
				requests.push({ kind: "graphql", variables });
				res.end(
					JSON.stringify({
						data: {
							repository: {
								pullRequests: {
									nodes: page.nodes,
									pageInfo: {
										endCursor: page.endCursor ?? null,
										hasNextPage: page.hasNextPage ?? false,
									},
								},
							},
						},
					}),
				);
				return;
			}
			const entry = {
				kind: "rest",
				method: req.method,
				url: req.url,
				body: body ? JSON.parse(body) : undefined,
			};
			requests.push(entry);
			const failure = onRest && onRest(entry);
			if (failure) {
				res.statusCode = failure.status;
				res.end(JSON.stringify({ message: failure.message }));
				return;
			}
			res.end("[]");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		requests,
		/** REST writes as "METHOD /path" strings, in order */
		writes: () =>
			requests
				.filter((r) => r.kind === "rest")
				.map((r) => `${r.method} ${r.url}`),
		comments: () =>
			requests
				.filter((r) => r.kind === "rest" && r.url.endsWith("/comments"))
				.map((r) => ({ url: r.url, body: r.body.body })),
		graphql: () => requests.filter((r) => r.kind === "graphql"),
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** Parses the `prDirtyStatuses` value out of a GITHUB_OUTPUT file. */
function parseOutput(text) {
	const match = text.match(/^prDirtyStatuses<<(\S+)\n([\s\S]*?)\n\1$/m);
	return match ? JSON.parse(match[2]) : undefined;
}

/**
 * Runs the action once. Starts from a clean environment so nothing leaks in
 * from the CI runner (GITHUB_*, INPUT_*).
 * @param {{url: string}} mock
 * @param {Record<string,string>} inputs action inputs, e.g. {dirtyLabel: "dirty"}
 * @param {Record<string,string>} [env] extra env, e.g. {GITHUB_EVENT_NAME: "push"}
 */
async function runAction(mock, inputs, env = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "label-conflict-"));
	const outputFile = path.join(dir, "output");
	fs.writeFileSync(outputFile, "");
	const inputEnv = {};
	for (const [name, value] of Object.entries({
		repoToken: "fake",
		...inputs,
	})) {
		inputEnv[`INPUT_${name.toUpperCase()}`] = value;
	}
	const child = spawn(process.execPath, [DIST], {
		env: {
			PATH: process.env.PATH,
			GITHUB_API_URL: mock.url,
			GITHUB_REPOSITORY: "owner/repo",
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_OUTPUT: outputFile,
			...inputEnv,
			...env,
		},
	});
	let stdout = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stdout += chunk));
	const code = await new Promise((resolve) => child.on("close", resolve));
	const output = parseOutput(fs.readFileSync(outputFile, "utf8"));
	fs.rmSync(dir, { recursive: true, force: true });
	return { code, stdout, output };
}

module.exports = { pr, startMock, runAction };
