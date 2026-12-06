import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

// Review Thread Resolution の起動条件に PR のイベントを流し、run ができて評価されるかを確かめる。
// issue_comment は既定のブランチで走るので、購読すると main に run ができる。
// pull_request_review_comment は、スレッドへの返信1件で pull_request_review と2本目の run を作る。
// ボットの本文の無いレビューも評価する。スレッドへの返信か、本文を省いて新しい指摘を付けた
// レビューかは、イベントの中身では区別できず、マージキューも無いので if で飛ばさない。

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = path.join(rootDir, ".github", "workflows", "review-thread-resolution.yml");

type Trigger = { types?: string[] } | null;
type Workflow = {
	on: Record<string, Trigger>;
	jobs: { refresh: { if?: string } };
};

type Outcome = "evaluated" | "no run";

type PrEvent = { name: string; event: string; action?: string; expected: Outcome };

// 直す前の定義（そのままの写し）。issue_comment と pull_request_review_comment を購読し、
// pull_request を購読していなかった。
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

// ボットの本文の無いレビューを飛ばす if（ideo-plus/fraktor-rs#1381 の形）。
const SKIP_BOT_NO_BODY_IF =
	"${{ !(github.event.sender.type == 'Bot' && github.event_name == 'pull_request_review'" +
	" && github.event.action == 'submitted' && !github.event.review.body) }}";

const EVENTS: PrEvent[] = [
	{ name: "人の push", event: "pull_request", action: "synchronize", expected: "evaluated" },
	{ name: "PR を開く", event: "pull_request", action: "opened", expected: "evaluated" },
	{ name: "PR を開き直す", event: "pull_request", action: "reopened", expected: "evaluated" },
	{ name: "ボットのレビュー", event: "pull_request_review", action: "submitted", expected: "evaluated" },
	{ name: "ボットのレビューの編集", event: "pull_request_review", action: "edited", expected: "evaluated" },
	{ name: "レビューの却下", event: "pull_request_review", action: "dismissed", expected: "evaluated" },
	{
		name: "スレッドへの返信のコメント",
		event: "pull_request_review_comment",
		action: "created",
		expected: "no run",
	},
	{ name: "トップレベルの対応済み", event: "issue_comment", action: "created", expected: "no run" },
	{ name: "ボットの要約の編集", event: "issue_comment", action: "edited", expected: "no run" },
	{ name: "毎日の再評価", event: "schedule", expected: "evaluated" },
	{ name: "手で流す評価", event: "workflow_dispatch", expected: "evaluated" },
];

const outcome = (workflow: Workflow, { event, action }: PrEvent): Outcome => {
	if (!(event in workflow.on)) return "no run";
	const types = workflow.on[event]?.types;
	if (action && types && !types.includes(action)) return "no run";
	return "evaluated";
};

const violations = (workflow: Workflow): string[] => {
	const found = EVENTS.filter((e) => outcome(workflow, e) !== e.expected).map(
		(e) => `${e.name}: ${outcome(workflow, e)}（期待は ${e.expected}）`,
	);
	if (workflow.jobs.refresh.if !== undefined) found.push("refresh に if がある");
	return found;
};

const current = (): Workflow => YAML.parse(fs.readFileSync(WORKFLOW, "utf-8")) as Workflow;

describe("Review Thread Resolution triggers", () => {
	it("runs only from PR events and evaluates every review", () => {
		expect(violations(current())).toEqual([]);
	});

	it("before the fix, comments ran on main and pushes got no status", () => {
		expect(violations(YAML.parse(BEFORE) as Workflow)).toEqual([
			"人の push: no run（期待は evaluated）",
			"PR を開く: no run（期待は evaluated）",
			"PR を開き直す: no run（期待は evaluated）",
			"スレッドへの返信のコメント: evaluated（期待は no run）",
			"トップレベルの対応済み: evaluated（期待は no run）",
			"ボットの要約の編集: evaluated（期待は no run）",
		]);
	});

	it("an if that skips bot reviews with no body is rejected", () => {
		const workflow = current();
		workflow.jobs.refresh.if = SKIP_BOT_NO_BODY_IF;
		expect(violations(workflow)).toEqual(["refresh に if がある"]);
	});
});
