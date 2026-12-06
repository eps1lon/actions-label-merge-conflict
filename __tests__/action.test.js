const test = require("node:test");
const assert = require("node:assert/strict");
const { pr, startMock, runAction } = require("./harness");

const base = { dirtyLabel: "dirty" };

/** Runs the action against a mock that serves `pages` of PRs in order. */
async function run({ pages, inputs = {}, env, onRest }) {
	const mock = await startMock(
		(_variables, call) => pages[Math.min(call, pages.length - 1)],
		onRest,
	);
	try {
		const result = await runAction(mock, { ...base, ...inputs }, env);
		return { mock, ...result };
	} finally {
		await mock.close();
	}
}

const page = (...nodes) => ({ nodes });

test("conflicting PR gets the dirty label and a comment", async () => {
	const { code, output, mock } = await run({
		pages: [page(pr({ number: 7, mergeable: "CONFLICTING" }))],
		inputs: { commentOnDirty: "please rebase" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 7: true });
	assert.deepEqual(mock.writes(), [
		"POST /repos/owner/repo/issues/7/labels",
		"POST /repos/owner/repo/issues/7/comments",
	]);
	assert.deepEqual(mock.comments(), [
		{ url: "/repos/owner/repo/issues/7/comments", body: "please rebase" },
	]);
});

test("conflicting PR that is already labeled is left alone", async () => {
	const { code, output, mock } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING", labels: ["dirty"] }))],
		inputs: { commentOnDirty: "please rebase" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 1: true });
	assert.deepEqual(mock.writes(), []);
});

test("conflicting PR without commentOnDirty gets no comment", async () => {
	const { mock } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING" }))],
	});
	assert.deepEqual(mock.writes(), ["POST /repos/owner/repo/issues/1/labels"]);
});

test("removeOnDirtyLabel is removed from a conflicting PR", async () => {
	const { mock } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING", labels: ["ready"] }))],
		inputs: { removeOnDirtyLabel: "ready" },
	});
	assert.deepEqual(mock.writes().sort(), [
		"DELETE /repos/owner/repo/issues/1/labels/ready",
		"POST /repos/owner/repo/issues/1/labels",
	]);
});

test("mergeable PR loses the dirty label and gets the clean comment", async () => {
	const { code, output, mock } = await run({
		pages: [page(pr({ number: 3, labels: ["dirty"] }))],
		inputs: { commentOnClean: "all clear" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 3: false });
	assert.deepEqual(mock.writes(), [
		"DELETE /repos/owner/repo/issues/3/labels/dirty",
		"POST /repos/owner/repo/issues/3/comments",
	]);
	assert.equal(mock.comments()[0].body, "all clear");
});

test("mergeable PR without the dirty label causes no writes", async () => {
	const { code, output, mock } = await run({
		pages: [page(pr({ labels: ["unrelated"] }))],
		inputs: { commentOnClean: "all clear" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 1: false });
	assert.deepEqual(mock.writes(), []);
});

test("all pages are processed and the cursor is passed on", async () => {
	const { output, mock } = await run({
		pages: [
			{
				nodes: [pr({ number: 1 })],
				endCursor: "cursor-1",
				hasNextPage: true,
			},
			page(pr({ number: 2, mergeable: "CONFLICTING" })),
		],
	});
	assert.deepEqual(output, { 1: false, 2: true });
	assert.deepEqual(
		mock.graphql().map((r) => r.variables.after),
		[null, "cursor-1"],
	);
});

test("UNKNOWN mergeable state is retried until it resolves", async () => {
	const { code, output, mock, stdout } = await run({
		pages: [
			page(pr({ mergeable: "UNKNOWN" })),
			page(pr({ mergeable: "CONFLICTING" })),
		],
		inputs: { retryAfter: "0", retryMax: "3" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 1: true });
	assert.equal(mock.graphql().length, 2);
	assert.match(stdout, /Retrying after 0s/);
});

test("retries stop at retryMax with a warning and an empty result", async () => {
	const { code, output, mock, stdout } = await run({
		pages: [page(pr({ mergeable: "UNKNOWN" }))],
		inputs: { retryAfter: "0", retryMax: "2" },
	});
	assert.equal(code, 0);
	assert.deepEqual(output, {});
	assert.equal(mock.graphql().length, 2);
	assert.match(stdout, /::warning::reached maximum allowed retries/);
});

test("an unhandled mergeable state fails the run", async () => {
	const { code, stdout } = await run({
		pages: [page(pr({ mergeable: "SOMETHING_NEW" }))],
	});
	assert.notEqual(code, 0);
	assert.match(stdout, /unhandled mergeable state 'SOMETHING_NEW'/);
});

test("push event filters PRs by the pushed branch", async () => {
	const { mock } = await run({
		pages: [page()],
		env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/release/1.x" },
	});
	assert.equal(mock.graphql()[0].variables.baseRefName, "release/1.x");
});

test("push of a tag does not filter by branch", async () => {
	const { mock } = await run({
		pages: [page()],
		env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v1" },
	});
	assert.equal(mock.graphql()[0].variables.baseRefName, null);
});

test("non-push events do not filter by branch", async () => {
	const { mock } = await run({ pages: [page()] });
	assert.equal(mock.graphql()[0].variables.baseRefName, null);
});

const noAccess = {
	status: 403,
	message: "Resource not accessible by integration",
};

test("missing permissions fail the run by default", async () => {
	const { code, stdout } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING" }))],
		onRest: () => noAccess,
	});
	assert.notEqual(code, 0);
	assert.match(stdout, /error adding "dirty"/);
});

test("continueOnMissingPermissions turns missing permissions into warnings", async () => {
	const { code, output, stdout } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING" }))],
		inputs: { continueOnMissingPermissions: "true", commentOnDirty: "rebase" },
		onRest: () => noAccess,
	});
	assert.equal(code, 0);
	assert.deepEqual(output, { 1: true });
	assert.match(stdout, /::warning::could not add label "dirty"/);
});

test("other API errors still fail with continueOnMissingPermissions", async () => {
	const { code } = await run({
		pages: [page(pr({ mergeable: "CONFLICTING" }))],
		inputs: { continueOnMissingPermissions: "true" },
		onRest: () => ({ status: 500, message: "boom" }),
	});
	assert.notEqual(code, 0);
});

test("a label already gone (404) is not an error and posts no clean comment", async () => {
	const { code, mock } = await run({
		pages: [page(pr({ labels: ["dirty"] }))],
		inputs: { commentOnClean: "all clear" },
		onRest: (req) =>
			req.method === "DELETE"
				? { status: 404, message: "Label does not exist" }
				: undefined,
	});
	assert.equal(code, 0);
	assert.deepEqual(mock.comments(), []);
});
