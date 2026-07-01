import { retrieve } from "@/lib/rag/retriever";
import { streamGeneration } from "@/lib/rag/generate";
import { validate } from "@/lib/rag/validate";
import type { Message, StreamEvent, Verdict } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FALLBACK_REPLY =
  "Thanks for reaching out! I want to make sure you get an accurate answer, so I'm routing this to a Hiver support specialist who will follow up with you shortly.";

/** Build a retrieval query from the conversation (latest customer intent). */
function buildQuery(conversation: Message[]): string {
  const lastCustomer = [...conversation]
    .reverse()
    .find((m) => m.role === "customer");
  const recent = conversation.slice(-3).map((m) => m.text).join("\n");
  return (lastCustomer?.text ?? recent).slice(0, 2000);
}

/** Turn a failed verdict into a correction hint for the regeneration prompt. */
function correctionFrom(verdict: Verdict): string {
  const parts: string[] = [];
  if (!verdict.deterministic.citationsValid) {
    parts.push(
      `you cited sources that were not provided: ${verdict.deterministic.invalidCitations.join(", ")}`,
    );
  }
  if (!verdict.deterministic.groundednessPass) {
    parts.push(
      `the reply was not sufficiently grounded in the sources (score ${verdict.deterministic.groundednessScore})`,
    );
  }
  if (verdict.judge.unsupportedClaims.length > 0) {
    parts.push(`unsupported claims: ${verdict.judge.unsupportedClaims.join("; ")}`);
  }
  if (verdict.judge.reasoning) parts.push(verdict.judge.reasoning);
  return parts.join(". ");
}

export async function POST(request: Request) {
  let conversation: Message[] = [];
  try {
    const body = await request.json();
    conversation = Array.isArray(body?.conversation) ? body.conversation : [];
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  if (conversation.length === 0) {
    return new Response("conversation must be a non-empty array", { status: 400 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: StreamEvent) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));

      /** Generate a full draft while streaming its tokens to the client. */
      const generateDraft = async (
        sources: Awaited<ReturnType<typeof retrieve>>,
        correction?: string,
      ): Promise<string> => {
        let draft = "";
        for await (const token of streamGeneration(sources, conversation, correction)) {
          draft += token;
          send({ type: "token", text: token });
        }
        return draft;
      };

      try {
        // 1. Retrieve grounding evidence.
        send({ type: "status", stage: "retrieving" });
        const query = buildQuery(conversation);
        const sources = await retrieve(query);
        send({ type: "sources", sources });

        // 2. First generation attempt (streamed live).
        send({ type: "status", stage: "generating", attempt: 1 });
        let draft = await generateDraft(sources);

        // 3. Validate.
        send({ type: "status", stage: "validating", attempt: 1 });
        let verdict = await validate(draft, sources);

        // 4. On failure: regenerate once with targeted feedback.
        if (!verdict.passed) {
          send({ type: "reset" });
          send({ type: "status", stage: "regenerating", attempt: 2 });
          draft = await generateDraft(sources, correctionFrom(verdict));

          send({ type: "status", stage: "validating", attempt: 2 });
          verdict = await validate(draft, sources);
          verdict.action = "regenerated";

          // 5. Still failing: safe templated fallback.
          if (!verdict.passed) {
            verdict.action = "fallback";
            draft = FALLBACK_REPLY;
            send({ type: "reset" });
            send({ type: "token", text: draft });
          }
        }

        send({ type: "verdict", verdict, finalText: draft });
        send({ type: "done" });
      } catch (err) {
        send({ type: "error", message: (err as Error).message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
