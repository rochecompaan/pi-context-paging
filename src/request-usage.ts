import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** How the next request can learn what was measured with each reply. */
export type UsageReference = {
	/** Tokens of the request that produced this reply, measured as {@link providerRequestTokens} does. */
	sentTokens(reply: AssistantMessage): number | undefined;
	/** The saved session, used when no sent size is known, for example after a restart. */
	savedMessages: readonly AgentMessage[] | undefined;
};

const providerCosts = new WeakMap<AgentMessage, number>();

/** Tokens a message adds to the provider request. Messages Pi does not send, such as `!!` output, add none. */
function providerCost(message: AgentMessage): number {
	const cached = providerCosts.get(message);
	if (cached !== undefined) return cached;
	// Pi's extension loader exposes no provider-side estimator. For converted messages,
	// estimateTokens counts what Pi's reply cap counts.
	const cost = convertToLlm([message]).reduce((total, provider) => total + estimateTokens(provider), 0);
	providerCosts.set(message, cost);
	return cost;
}

/** Tokens of a request as the provider sees it: resident input plus every message Pi sends. */
export function providerRequestTokens(messages: readonly AgentMessage[], residentTokens: number): number {
	return messages.reduce((total, message) => total + providerCost(message), residentTokens);
}

/** Usage Pi may read from this message: a finished reply with a positive count, else 0. */
function usageOf(message: AgentMessage): number {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return 0;
	return message.usage ? calculateContextTokens(message.usage) : 0;
}

/** Tokens of the saved messages before each saved reply, keyed by the reply's timestamp. */
function savedPrefixTokens(saved: readonly AgentMessage[], residentTokens: number): Map<number, number> {
	const prefixes = new Map<number, number>();
	let tokens = residentTokens;
	for (const message of saved) {
		if (message.role === "assistant") prefixes.set(message.timestamp, tokens);
		tokens += providerCost(message);
	}
	return prefixes;
}

/**
 * Pi sizes the reply from the usage on one kept assistant reply plus estimates of the messages after
 * it. That usage was measured on the request that produced the reply. When paging or an earlier
 * `context` handler has since removed or shortened messages before the reply, the usage still counts
 * them, and Pi can leave almost no room for the reply.
 *
 * In the outgoing copy only, lower each reply's usage by how much the messages before it have shrunk
 * since it was measured. Later handlers can still change which reply Pi reads, so every reply gets its
 * own value, and none is raised: whichever reply Pi reads, its estimate can only fall. Messages after
 * a reply and messages Pi does not send, such as `!!` shell output, do not change its value.
 *
 * Without a recorded size, compare with the saved session, and take the larger of two targets: the
 * measured usage less what the request lost against the session, and the local estimate. The first
 * keeps measured usage when messages were only added; the second covers history removed before the
 * restart, which the saved session still holds.
 */
export function alignUsageWithRequest(
	messages: AgentMessage[], residentTokens: number, reference: UsageReference,
): AgentMessage[] {
	let saved: Map<number, number> | undefined;
	let aligned: AgentMessage[] | undefined;
	let prefixTokens = residentTokens;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const measured = usageOf(message);
		if (measured > 0) {
			const reply = message as AssistantMessage;
			const sent = reference.sentTokens(reply);
			let target: number | undefined;
			if (sent !== undefined) {
				target = measured - (sent - prefixTokens);
			} else if (reference.savedMessages) {
				saved ??= savedPrefixTokens(reference.savedMessages, residentTokens);
				const savedTokens = saved.get(reply.timestamp);
				if (savedTokens !== undefined) {
					target = Math.max(measured - (savedTokens - prefixTokens), prefixTokens + providerCost(reply));
				}
			}
			const tokens = target === undefined ? measured : Math.max(1, Math.round(target));
			if (tokens < measured) {
				aligned ??= [...messages];
				aligned[index] = { ...reply, usage: { ...reply.usage, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens } };
			}
		}
		prefixTokens += providerCost(message);
	}
	return aligned ?? messages;
}
