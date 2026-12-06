import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

// Review Thread Resolution の起動条件に PR のイベントを流し、run とジョブができるかを確かめる。
// issue_comment は既定のブランチで走るので、購読すると main に run ができる。
// pull_request_review_comment は、スレッドへの返信1件で pull_request_review と2本目の run を作る。
// base を main に付け替えたときは head が変わらず、pull_request の edited しか来ない。
// ボットの本文の無いレビューも評価する。スレッドへの返信か、本文を省いて新しい指摘を付けた
// レビューかは、イベントの中身では区別できず、マージキューも無いので if で飛ばさない。

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = path.join(rootDir, ".github", "workflows", "review-thread-resolution.yml");

type Trigger = { types?: string[] } | null;
type Workflow = {
	on: Record<string, Trigger>;
	jobs: { refresh: { if?: string } };
};

type Outcome = "evaluated" | "skipped" | "no run";

type Payload = Record<string, unknown>;

// base の変わらない PR の編集は、run ができなくてもジョブが飛ばされてもよい。
type PrEvent = { name: string; event: string; payload: Payload; expected: Outcome | Outcome[] };

// 起動条件で使う分だけの GitHub Actions の式（!、&&、||、==、!=、括弧、文字列、null、プロパティ）。
const TOKEN = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|[!().])|([A-Za-z_][A-Za-z0-9_-]*))/y;

type Token = { kind: "str" | "op" | "name"; text: string };

const tokenize = (source: string): Token[] => {
	const text = source
		.trim()
		.replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
		.trim();
	const tokens: Token[] = [];
	TOKEN.lastIndex = 0;
	while (TOKEN.lastIndex < text.length) {
		const match = TOKEN.exec(text);
		if (!match)
			throw new Error(`式を読めない: ${text.slice(TOKEN.lastIndex, TOKEN.lastIndex + 20)}`);
		if (match[1] !== undefined) tokens.push({ kind: "str", text: match[1] });
		else if (match[2] !== undefined) tokens.push({ kind: "op", text: match[2] });
		else tokens.push({ kind: "name", text: match[3] });
	}
	return tokens;
};

const truthy = (value: unknown): boolean =>
	value !== null && value !== undefined && value !== false && value !== 0 && value !== "";

const looseEqual = (left: unknown, right: unknown): boolean =>
	typeof left === "string" && typeof right === "string"
		? left.toLowerCase() === right.toLowerCase()
		: (left ?? null) === (right ?? null);

const evaluate = (source: string, context: Record<string, unknown>): unknown => {
	const tokens = tokenize(source);
	let pos = 0;
	const peek = () => tokens[pos]?.text;
	const take = (expected?: string): Token => {
		const token = tokens[pos++];
		if (!token || (expected !== undefined && token.text !== expected)) {
			throw new Error(`${expected} のはずが ${token?.text}`);
		}
		return token;
	};
	const primary = (): unknown => {
		const token = take();
		if (token.text === "(") {
			const result = disjunction();
			take(")");
			return result;
		}
		if (token.kind === "str") return token.text.slice(1, -1).replaceAll("''", "'");
		if (token.text === "true" || token.text === "false") return token.text === "true";
		if (token.text === "null") return null;
		let result: unknown = context[token.text];
		while (peek() === ".") {
			take();
			const key = take().text;
			result =
				result !== null && typeof result === "object"
					? (result as Record<string, unknown>)[key]
					: undefined;
		}
		return result;
	};
	const unary = (): unknown => {
		if (peek() === "!") {
			take();
			return !truthy(unary());
		}
		const left = primary();
		if (peek() === "==" || peek() === "!=") {
			const op = take().text;
			const equal = looseEqual(left, primary());
			return op === "==" ? equal : !equal;
		}
		return left;
	};
	const conjunction = (): unknown => {
		let result = unary();
		while (peek() === "&&") {
			take();
			const right = unary();
			result = truthy(result) ? right : result;
		}
		return result;
	};
	const disjunction = (): unknown => {
		let result = conjunction();
		while (peek() === "||") {
			take();
			const right = conjunction();
			result = truthy(result) ? result : right;
		}
		return result;
	};
	const result = disjunction();
	if (pos !== tokens.length) throw new Error(`余った字句 ${peek()}`);
	return result;
};

// 直す前の定義（そのままの写し）。issue_comment と pull_request_review_comment を購読し、
// pull_request を購読しておらず、ジョブに if が無かった。
const BEFORE = `name: Review Thread Resolution

on:
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  schedule:
    - cron: "17 18 * * *"
  workflow_dispatch:
    inputs:
      pr_number:
        description: PR number to refresh. Leave empty to refresh all open main PRs.
        required: false
        type: string
      wait_for_other_checks:
        description: Wait for other PR checks before evaluating review threads.
        required: false
        default: true
        type: boolean

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
    permissions:
      contents: read
      checks: write
      statuses: write
      issues: read
      pull-requests: read
    with:
      pr_number: \${{ inputs.pr_number }}
      wait_for_other_checks: \${{ inputs.wait_for_other_checks }}
      base_branch: main
      required_context: Check unresolved comments
      # Publish the status on Dependabot PRs too, so that a required status does not leave them waiting.
      skip_status_for_dependabot: "false"
      ci_ref: v1
`;

// ボットの本文の無いレビューを飛ばす if（ideo-plus/fraktor-rs#1381 の形）。マージキューの
// 無いリポジトリでは、本文を省いた新しい指摘のレビューを取りこぼす。
const SKIP_BOT_NO_BODY_IF =
	"${{ !(github.event.sender.type == 'Bot' && github.event_name == 'pull_request_review'" +
	" && github.event.action == 'submitted' && !github.event.review.body) }}";

const sender = (login: string) => ({
	login,
	type: login.endsWith("[bot]") ? "Bot" : "User",
});

const pr = (action: string, login: string, changes?: Payload): Payload => ({
	action,
	sender: sender(login),
	pull_request: { number: 42 },
	...(changes ? { changes } : {}),
});

const review = (action: string, login: string, body: string | null): Payload => ({
	action,
	sender: sender(login),
	pull_request: { number: 42 },
	review: { body },
});

const comment = (action: string, login: string): Payload => ({
	action,
	sender: sender(login),
	issue: { number: 42, pull_request: { url: "u" } },
	comment: { user: { login }, body: "x" },
});

const RETARGET = { base: { ref: { from: "develop" }, sha: { from: "0".repeat(40) } } };
const BODY_EDIT = { body: { from: "old" } };
const CODERABBIT = "coderabbitai[bot]";

const EVENTS: PrEvent[] = [
	{
		name: "人の push",
		event: "pull_request",
		payload: pr("synchronize", "j5ik2o"),
		expected: "evaluated",
	},
	{
		name: "ボットの push",
		event: "pull_request",
		payload: pr("synchronize", "dependabot[bot]"),
		expected: "evaluated",
	},
	{
		name: "PR を開く",
		event: "pull_request",
		payload: pr("opened", "j5ik2o"),
		expected: "evaluated",
	},
	{
		name: "PR を開き直す",
		event: "pull_request",
		payload: pr("reopened", "j5ik2o"),
		expected: "evaluated",
	},
	{
		name: "base を main に付け替える",
		event: "pull_request",
		payload: pr("edited", "j5ik2o", RETARGET),
		expected: "evaluated",
	},
	{
		name: "PR の本文の編集",
		event: "pull_request",
		payload: pr("edited", CODERABBIT, BODY_EDIT),
		expected: ["skipped", "no run"],
	},
	{
		name: "ボットの本文のあるレビュー",
		event: "pull_request_review",
		payload: review("submitted", CODERABBIT, "Actionable comments posted: 2"),
		expected: "evaluated",
	},
	{
		name: "スレッドへの返信（本文の無いレビュー）",
		event: "pull_request_review",
		payload: review("submitted", CODERABBIT, null),
		expected: "evaluated",
	},
	{
		name: "ボットの本文が空のレビュー",
		event: "pull_request_review",
		payload: review("submitted", CODERABBIT, ""),
		expected: "evaluated",
	},
	{
		name: "ボットのレビューの編集",
		event: "pull_request_review",
		payload: review("edited", CODERABBIT, "Actionable comments posted: 2"),
		expected: "evaluated",
	},
	{
		name: "レビューの却下",
		event: "pull_request_review",
		payload: review("dismissed", CODERABBIT, null),
		expected: "evaluated",
	},
	{
		name: "スレッドへの返信のコメント",
		event: "pull_request_review_comment",
		payload: comment("created", CODERABBIT),
		expected: "no run",
	},
	{
		name: "トップレベルの対応済み",
		event: "issue_comment",
		payload: comment("created", "j5ik2o"),
		expected: "no run",
	},
	{
		name: "ボットの要約の編集",
		event: "issue_comment",
		payload: comment("edited", CODERABBIT),
		expected: "no run",
	},
	{ name: "毎日の再評価", event: "schedule", payload: {}, expected: "evaluated" },
	{ name: "手で流す評価", event: "workflow_dispatch", payload: {}, expected: "evaluated" },
];

const outcome = (workflow: Workflow, { event, payload }: PrEvent): Outcome => {
	if (!(event in workflow.on)) return "no run";
	const types = workflow.on[event]?.types;
	const action = payload.action;
	if (typeof action === "string" && types && !types.includes(action)) return "no run";
	const jobIf = workflow.jobs.refresh.if;
	if (jobIf === undefined) return "evaluated";
	const context = { github: { event_name: event, event: payload }, inputs: {} };
	return truthy(evaluate(jobIf, context)) ? "evaluated" : "skipped";
};

const violations = (workflow: Workflow): string[] =>
	EVENTS.filter((e) => ![e.expected].flat().includes(outcome(workflow, e))).map(
		(e) => `${e.name}: ${outcome(workflow, e)}（期待は ${[e.expected].flat().join(" か ")}）`,
	);

const current = (): Workflow => YAML.parse(fs.readFileSync(WORKFLOW, "utf-8")) as Workflow;

describe("Review Thread Resolution triggers", () => {
	it("runs only from PR events and skips only PR edits that keep the base", () => {
		expect(violations(current())).toEqual([]);
	});

	it("before the fix, comments ran on main and pushes and retargets got no status", () => {
		expect(violations(YAML.parse(BEFORE) as Workflow)).toEqual([
			"人の push: no run（期待は evaluated）",
			"ボットの push: no run（期待は evaluated）",
			"PR を開く: no run（期待は evaluated）",
			"PR を開き直す: no run（期待は evaluated）",
			"base を main に付け替える: no run（期待は evaluated）",
			"スレッドへの返信のコメント: evaluated（期待は no run）",
			"トップレベルの対応済み: evaluated（期待は no run）",
			"ボットの要約の編集: evaluated（期待は no run）",
		]);
	});

	it("without edited, a retarget to main gets no status", () => {
		const workflow = current();
		workflow.on.pull_request = { types: ["opened", "synchronize", "reopened"] };
		delete workflow.jobs.refresh.if;
		expect(violations(workflow)).toEqual(["base を main に付け替える: no run（期待は evaluated）"]);
	});

	it("an if that skips bot reviews with no body misses new threads", () => {
		const workflow = current();
		workflow.jobs.refresh.if = SKIP_BOT_NO_BODY_IF;
		expect(violations(workflow)).toEqual([
			"PR の本文の編集: evaluated（期待は skipped か no run）",
			"スレッドへの返信（本文の無いレビュー）: skipped（期待は evaluated）",
			"ボットの本文が空のレビュー: skipped（期待は evaluated）",
		]);
	});
});
