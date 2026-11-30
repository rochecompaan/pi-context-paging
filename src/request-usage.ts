import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** How the next request can learn what was measured with each reply. */
export type UsageReference = {
	/** Tokens of the request that produced the reply with this timestamp, as {@link alignUsageWithRequest} counted them. */
	sentTokens(timestamp: number): number | undefined;
	/** The saved session, used when no sent size is known, for example after a restart. */
	savedMessages: readonly AgentMessage[] | undefined;
};

export type AlignedRequest = {
	messages: AgentMessage[];
	/** Tokens of the whole request, to record against the reply it produces. */
	sentTokens: number;
};

const providerCosts = new WeakMap<AgentMessage, number>();

/**
 * Tokens a message adds to the provider request. Messages Pi does not send, such as `!!` output, add
 * none. Images also count as none: Pi's `images.blockImages` setting can replace them after this
 * runs, so paging cannot know their cost, and removing an image must never earn the reply more room.
 */
function providerCost(message: AgentMessage): number {
	const cached = providerCosts.get(message);
	if (cached !== undefined) return cached;
	// Pi's extension loader exposes no provider-side estimator. For converted messages,
	// estimateTokens counts what Pi's reply cap counts.
	const cost = convertToLlm([message]).reduce((total, provider) => {
		const withoutImages = (provider.role === "user" || provider.role === "toolResult") && Array.isArray(provider.content)
			? { ...provider, content: provider.content.filter((block) => block.type !== "image") }
			: provider;
		return total + estimateTokens(withoutImages as AgentMessage);
	}, 0);
	providerCosts.set(message, cost);
	return cost;
}

/** A finished reply whose usage Pi may read. */
function measuredReply(message: AgentMessage): AssistantMessage | undefined {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return undefined;
	return message.usage && calculateContextTokens(message.usage) > 0 ? message : undefined;
}

/**
 * Tokens of the saved messages before each saved reply, keyed by the reply's timestamp. A timestamp
 * shared by two replies does not identify either, so it maps to undefined.
 */
function savedPrefixTokens(saved: readonly AgentMessage[]): Map<number, number | undefined> {
	const prefixes = new Map<number, number | undefined>();
	let tokens = 0;
	for (const message of saved) {
		if (message.role === "assistant") {
			prefixes.set(message.timestamp, prefixes.has(message.timestamp) ? undefined : tokens);
		}
		tokens += providerCost(message);
	}
	return prefixes;
}

function replyTimestampCounts(messages: readonly AgentMessage[]): Map<number, number> {
	const counts = new Map<number, number>();
	for (const message of messages) {
		if (message.role === "assistant") counts.set(message.timestamp, (counts.get(message.timestamp) ?? 0) + 1);
	}
	return counts;
}

/**
 * Pi sizes the reply from the usage on one kept assistant reply plus estimates of the messages after
 * it. That usage was measured on the request that produced the reply. When paging or an earlier
 * handler has since removed or shortened messages before the reply, the usage still counts them, and
 * Pi can leave almost no room for the reply.
 *
 * Takes the full request, system messages included, as a `context_with_system` handler sees it. In
 * this copy only, each reply's usage is lowered by how much the messages before it have shrunk since
 * it was measured. Every reply gets its own value and none is raised, so whichever reply Pi reads, its
 * estimate can only fall. Messages after a reply do not change its value. A reply whose timestamp is
 * not unique keeps its measured usage, because it cannot be matched to its measurement.
 *
 * Without a recorded size, compare with the saved session, and take the larger of two targets: the
 * measured usage less what the request lost against the session, and the local estimate. The first
 * keeps measured usage when messages were only added; the second covers history removed before the
 * restart, which the saved session still holds.
 */
export function alignUsageWithRequest(messages: AgentMessage[], reference: UsageReference): AlignedRequest {
	let saved: Map<number, number | undefined> | undefined;
	let counts: Map<number, number> | undefined;
	let aligned: AgentMessage[] | undefined;
	let prefixTokens = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const reply = measuredReply(message);
		if (reply) {
			counts ??= replyTimestampCounts(messages);
			const measured = calculateContextTokens(reply.usage);
			let target: number | undefined;
			if (counts.get(reply.timestamp) === 1) {
				const sent = reference.sentTokens(reply.timestamp);
				if (sent !== undefined) {
					target = measured - (sent - prefixTokens);
				} else if (reference.savedMessages) {
					saved ??= savedPrefixTokens(reference.savedMessages);
					const savedTokens = saved.get(reply.timestamp);
					if (savedTokens !== undefined) {
						target = Math.max(measured - (savedTokens - prefixTokens), prefixTokens + providerCost(reply));
					}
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
	return { messages: aligned ?? messages, sentTokens: prefixTokens };
}
