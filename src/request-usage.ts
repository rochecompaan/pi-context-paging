import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };

function usageTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** The usage Pi trusts for an estimate: from a finished assistant reply with a positive count. */
function measuredUsage(message: AgentMessage): Usage | undefined {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return undefined;
	const usage = message.usage as Usage | undefined;
	return usage && usageTokens(usage) > 0 ? usage : undefined;
}

/**
 * Pi sizes the reply from the last kept assistant usage plus estimates of the messages after it.
 * After a trim, that usage still counts the removed history, so Pi can leave almost no room for the
 * reply. In the outgoing copy only, set each kept usage so that Pi's sum equals the paging estimate
 * of the trimmed request, whichever reply Pi picks. Saved messages keep their measured usage.
 */
export function alignUsageWithRequest(messages: readonly AgentMessage[], requestTokens: number): AgentMessage[] {
	const aligned = [...messages];
	let after = 0;
	for (let index = aligned.length - 1; index >= 0; index--) {
		const message = aligned[index]!;
		const usage = measuredUsage(message);
		if (usage) {
			const tokens = Math.max(1, Math.round(requestTokens - after));
			aligned[index] = { ...message, usage: { ...usage, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens } } as AgentMessage;
		}
		after += estimateTokens(message);
	}
	return aligned;
}
