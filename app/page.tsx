"use client";

import { useEffect, useRef, useState } from "react";
import type { Message, RetrievedSource, StreamEvent, Verdict } from "@/lib/types";

interface ChatMessage extends Message {
  sources?: RetrievedSource[];
  verdict?: Verdict;
}

const SAMPLE =
  "Hi, we got a message that our Hiver free trial is about to end in 1 day. We need to keep the account running — can you help?";

const STAGE_LABEL: Record<string, string> = {
  retrieving: "Retrieving similar past cases…",
  generating: "Drafting a grounded reply…",
  validating: "Validating groundedness…",
  regenerating: "Draft rejected — regenerating with feedback…",
};

export default function Home() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState(SAMPLE);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [liveSources, setLiveSources] = useState<RetrievedSource[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, draft, stage]);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;

    const nextConversation: ChatMessage[] = [...messages, { role: "customer", text }];
    setMessages(nextConversation);
    setInput("");
    setBusy(true);
    setStage("retrieving");
    setDraft("");
    setLiveSources([]);

    try {
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation: nextConversation.map((m) => ({ role: m.role, text: m.text })),
        }),
      });

      if (!res.ok || !res.body) {
        throw new Error(`Request failed: ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentDraft = "";
      let sources: RetrievedSource[] = [];

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";

        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5).trim()) as StreamEvent;

          switch (event.type) {
            case "status":
              setStage(event.stage);
              break;
            case "sources":
              sources = event.sources;
              setLiveSources(event.sources);
              break;
            case "token":
              currentDraft += event.text;
              setDraft(currentDraft);
              break;
            case "reset":
              currentDraft = "";
              setDraft("");
              break;
            case "verdict":
              setMessages((prev) => [
                ...prev,
                {
                  role: "agent",
                  text: event.finalText,
                  sources,
                  verdict: event.verdict,
                },
              ]);
              setDraft("");
              break;
            case "error":
              setMessages((prev) => [
                ...prev,
                { role: "agent", text: `⚠️ ${event.message}` },
              ]);
              setDraft("");
              break;
            case "done":
              break;
          }
        }
      }
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { role: "agent", text: `⚠️ ${(err as Error).message}` },
      ]);
    } finally {
      setBusy(false);
      setStage(null);
      setLiveSources([]);
    }
  }

  return (
    <div className="mx-auto flex h-screen w-full max-w-3xl flex-col px-4">
      <header className="border-b border-black/10 py-4 dark:border-white/15">
        <h1 className="text-lg font-semibold">Hiver Support Bot</h1>
        <p className="text-sm text-zinc-500">
          Grounded in past support conversations · RAG + validation gate
        </p>
      </header>

      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto py-6">
        {messages.length === 0 && !busy && (
          <p className="mt-10 text-center text-sm text-zinc-400">
            Send a customer message to get a grounded support reply.
          </p>
        )}

        {messages.map((m, i) => (
          <MessageBubble key={i} message={m} />
        ))}

        {busy && (
          <div className="mr-auto max-w-[85%] space-y-2">
            {stage && (
              <div className="flex items-center gap-2 text-xs text-zinc-500">
                <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                {STAGE_LABEL[stage] ?? stage}
              </div>
            )}
            {liveSources.length > 0 && <SourceList sources={liveSources} />}
            {draft && (
              <div className="whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-zinc-100 px-4 py-3 text-sm dark:bg-zinc-800">
                {draft}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-black/10 py-4 dark:border-white/15">
        <div className="flex items-end gap-2">
          <textarea
            className="flex-1 resize-none rounded-xl border border-black/15 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500 dark:border-white/20"
            rows={2}
            placeholder="Type a customer message…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            disabled={busy}
          />
          <button
            onClick={send}
            disabled={busy || !input.trim()}
            className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
          >
            {busy ? "…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const isCustomer = message.role === "customer";
  return (
    <div className={isCustomer ? "ml-auto max-w-[85%]" : "mr-auto max-w-[85%] space-y-2"}>
      {!isCustomer && message.verdict && <VerdictBadge verdict={message.verdict} />}
      {!isCustomer && message.sources && message.sources.length > 0 && (
        <SourceList sources={message.sources} />
      )}
      <div
        className={
          isCustomer
            ? "whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-emerald-600 px-4 py-3 text-sm text-white"
            : "whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-zinc-100 px-4 py-3 text-sm dark:bg-zinc-800"
        }
      >
        {message.text}
      </div>
    </div>
  );
}

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const tone = verdict.passed
    ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300"
    : "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950 dark:text-amber-300";
  const label = verdict.passed
    ? verdict.action === "regenerated"
      ? "Validated (after 1 regeneration)"
      : "Validated & grounded"
    : "Failed validation — safe fallback sent";

  return (
    <details className={`rounded-lg border px-3 py-1.5 text-xs ${tone}`}>
      <summary className="cursor-pointer list-none font-medium">
        {verdict.passed ? "✓ " : "⚠ "}
        {label}
      </summary>
      <div className="mt-2 space-y-1 font-mono text-[11px] opacity-90">
        <div>groundedness score: {verdict.deterministic.groundednessScore}</div>
        <div>citations valid: {String(verdict.deterministic.citationsValid)}</div>
        <div>judge grounded: {String(verdict.judge.grounded)}</div>
        {verdict.judge.unsupportedClaims.length > 0 && (
          <div>unsupported: {verdict.judge.unsupportedClaims.join("; ")}</div>
        )}
        {verdict.judge.reasoning && <div>judge: {verdict.judge.reasoning}</div>}
      </div>
    </details>
  );
}

function SourceList({ sources }: { sources: RetrievedSource[] }) {
  return (
    <details className="rounded-lg border border-black/10 px-3 py-1.5 text-xs dark:border-white/15">
      <summary className="cursor-pointer list-none font-medium text-zinc-500">
        {sources.length} retrieved source{sources.length === 1 ? "" : "s"}
      </summary>
      <ul className="mt-2 space-y-2">
        {sources.map((s) => (
          <li key={s.id} className="border-l-2 border-emerald-400 pl-2">
            <div className="font-mono text-[11px] text-zinc-500">
              [{s.label}] {s.subject} · score {s.score}
            </div>
            <div className="line-clamp-2 text-zinc-600 dark:text-zinc-400">{s.answer}</div>
          </li>
        ))}
      </ul>
    </details>
  );
}
