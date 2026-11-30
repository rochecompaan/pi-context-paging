import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateContextTokens, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** Tokens of the request that produced the reply with this timestamp, as {@link alignUsageWithRequest} counted them. */
export type SentTokens = (timestamp: number) => number | undefined;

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
		return total + estimateTokens(withoutImages);
	}, 0);
	providerCosts.set(message, cost);
	return cost;
}

/** A finished reply whose usage Pi may read. */
export function measuredReply(message: AgentMessage): AssistantMessage | undefined {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return undefined;
	return message.usage && calculateContextTokens(message.usage) > 0 ? message : undefined;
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
 * A reply without a recorded size, for example from a session saved before paging recorded sizes,
 * also keeps its measured usage. That can leave Pi's cap too small, but never too large.
 */
export function alignUsageWithRequest(messages: AgentMessage[], sentTokens: SentTokens): AlignedRequest {
	let counts: Map<number, number> | undefined;
	let aligned: AgentMessage[] | undefined;
	let prefixTokens = 0;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const reply = measuredReply(message);
		if (reply) {
			counts ??= replyTimestampCounts(messages);
			const measured = calculateContextTokens(reply.usage);
			const sent = counts.get(reply.timestamp) === 1 ? sentTokens(reply.timestamp) : undefined;
			const tokens = sent === undefined ? measured : Math.max(1, Math.round(measured - (sent - prefixTokens)));
			if (tokens < measured) {
				aligned ??= [...messages];
				aligned[index] = { ...reply, usage: { ...reply.usage, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens } };
			}
		}
		prefixTokens += providerCost(message);
	}
	return { messages: aligned ?? messages, sentTokens: prefixTokens };
}
