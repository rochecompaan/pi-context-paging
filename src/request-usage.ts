import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** The usage Pi trusts for an estimate: from a finished assistant reply with a positive count. */
function hasMeasuredUsage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant"
		&& message.stopReason !== "aborted" && message.stopReason !== "error"
		&& message.usage !== undefined && calculateContextTokens(message.usage) > 0;
}

/**
 * Pi sizes the reply from the provider messages: the last kept assistant usage plus Pi's estimate of
 * each converted message after it. After a trim, that usage still counts the removed history, so Pi
 * can leave almost no room for the reply. In the outgoing copy only, set each kept usage so that
 * Pi's sum equals the paging estimate of what reaches the provider, whichever reply Pi picks.
 * Messages that Pi leaves out of the provider request, such as `!!` shell output, count for nothing.
 * Saved messages keep their measured usage.
 */
export function alignUsageWithRequest(messages: readonly AgentMessage[], requestTokens: number): AgentMessage[] {
	const converted = messages.map((message) => convertToLlm([message]));
	const droppedTokens = messages.reduce((total, message, index) =>
		converted[index]!.length === 0 && message.role !== "system" ? total + estimateTokens(message) : total, 0);
	const providerTokens = requestTokens - droppedTokens;
	const aligned = [...messages];
	let after = 0;
	for (let index = aligned.length - 1; index >= 0; index--) {
		const message = aligned[index]!;
		if (hasMeasuredUsage(message)) {
			const tokens = Math.max(1, Math.round(providerTokens - after));
			aligned[index] = { ...message, usage: { ...message.usage, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens } };
		}
		// Pi's extension loader exposes no provider-side estimator. For converted user, assistant, and
		// tool-result messages, estimateTokens counts what Pi's reply cap counts.
		after += converted[index]!.reduce((total, providerMessage) => total + estimateTokens(providerMessage), 0);
	}
	return aligned;
}
