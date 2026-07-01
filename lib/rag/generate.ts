import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { openai } from "../openai";
import { config } from "../config";
import type { Message, RetrievedSource } from "../types";

/**
 * Turn retrieved evidence into the SOURCES block the model must ground itself in.
 * We only expose the agent's answer (the actual support knowledge) plus the
 * original question for context, each tagged with a citation label.
 */
function renderSources(sources: RetrievedSource[]): string {
  if (sources.length === 0) {
    return "(no relevant past cases were found)";
  }
  return sources
    .map(
      (s) =>
        `[${s.label}] (subject: ${s.subject})\nPast customer asked: ${s.question}\nSupport answered: ${s.answer}`,
    )
    .join("\n\n");
}

const SYSTEM_PROMPT = `You are a customer support assistant for Hiver.

You must answer ONLY using the information in the SOURCES block below, which
contains how Hiver support handled similar past cases. Rules:
- Ground your reply in what support actually did in the SOURCES. Every factual
  statement MUST end with an inline citation tag naming the source it came from,
  e.g. "We can extend your trial to avoid any interruption [S2]."
- You MUST include at least one [S#] tag whenever the SOURCES are relevant. Only
  use tags (S1, S2, ...) that appear in the SOURCES block; never invent tags.
- If the SOURCES genuinely do not cover the question, do NOT guess: say you don't
  have enough information and that you'll route the request to a specialist.
- Prefer describing what Hiver support does in these cases (e.g. "trials can be
  extended [S2]") rather than personally promising to perform account actions.
- Match the concise, friendly tone of the support answers in SOURCES. Do not add
  survey links, tracking URLs, or placeholder names like "[Your Name]".`;

/** Build the chat-completions message array. */
export function buildMessages(
  sources: RetrievedSource[],
  history: Message[],
  correction?: string,
): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "system",
      content: `SOURCES (authoritative — ground every claim here and cite it):\n\n${renderSources(sources)}`,
    },
  ];

  // Map the conversation history: customer -> user, agent -> assistant.
  for (const m of history) {
    messages.push({
      role: m.role === "customer" ? "user" : "assistant",
      content: m.text,
    });
  }

  messages.push({
    role: "system",
    content:
      "Draft the next support reply to the customer. Cite sources inline with [S#] tags.",
  });

  if (correction) {
    messages.push({
      role: "system",
      content: `Your previous draft was rejected by the validation layer: ${correction}\nProduce a corrected reply that is fully grounded in SOURCES and cites them. If SOURCES truly do not cover this, say you'll route to a specialist instead of guessing.`,
    });
  }

  return messages;
}

/** Stream a grounded reply as a sequence of token deltas. */
export async function* streamGeneration(
  sources: RetrievedSource[],
  history: Message[],
  correction?: string,
): AsyncGenerator<string> {
  const stream = await openai().chat.completions.create({
    model: config.generationModel,
    messages: buildMessages(sources, history, correction),
    temperature: 0.2,
    stream: true,
  });

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) yield delta;
  }
}
