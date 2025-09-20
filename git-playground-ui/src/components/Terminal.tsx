import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { toast } from "react-toastify";

type WSMessage =
  | { type: "system"; message: string }
  | { type: "input"; message: string }
  | { type: "output"; message: string }
  | { type: "error"; message: string }
  | { type: "prompt"; message: string };

export default function Terminal({ sessionId }: { sessionId: string }) {
  const [lines, setLines] = useState<WSMessage[]>([]);
  const [input, setInput] = useState("");
  const wsRef = useRef<WebSocket | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ws = new WebSocket("ws://localhost:3000/ws");
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "start", sessionId }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as WSMessage;

        // Only show toast for critical or session errors, not all command errors
        if (msg.type === "error") {
          // Critical/special errors: session, rate limit, forbidden, network, command-too-long, setup failures
          if (
            msg.message &&
            (
              msg.message.includes("Unknown or expired session") ||
              msg.message.includes("Session not started") ||
              msg.message.includes("Session expired or missing") ||
              msg.message.includes("Rate limit exceeded") ||
              msg.message.includes("forbidden token in command") ||
              msg.message.includes("network tokens not allowed") ||
              msg.message.includes("command too long") ||
              msg.message.includes("This scenario could not be reproduced with git commands only.") ||
              msg.message.includes("Setup command failed") ||
              msg.message.includes("Error during scenario setup")
            )
          ) {
            toast.error(msg.message);
          }
          setLines((prev) => [...prev, msg]);
          return;
        }

        setLines((prev) => [...prev, msg]);
      } catch {
        toast.error("Invalid WebSocket message received.");
      }
    };

    return () => ws.close();
  }, [sessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;

    if (!trimmed.startsWith("git")) {
      toast.error("Only git commands are allowed");
      setInput("");
      return;
    }

    wsRef.current?.send(trimmed);
    setInput("");
  };

  const renderLine = (line: WSMessage, i: number) => {
    switch (line.type) {
      case "system":
        return (
          <div key={i} className="text-blue-400">
            {line.message}
          </div>
        );
      case "input":
        return (
          <div key={i} className="text-green-400">
            {line.message}
          </div>
        );
      case "output":
        return (
          <div key={i} className="text-gray-200 whitespace-pre-wrap">
            {line.message}
          </div>
        );
      case "prompt":
        return (
          <div key={i} className="text-green-500">
            {line.message}
          </div>
        );
      case "error":
        // Show errors in red in the terminal
        return (
          <div key={i} className="text-red-400">
            {line.message}
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <motion.div
      className="w-full max-w-2xl bg-black text-sm font-mono rounded-2xl shadow-lg p-4 flex flex-col h-[500px] m-auto"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
    >
      <div className="flex-1 overflow-y-auto space-y-1 pr-2">
        {lines.map((line, i) => renderLine(line, i))}
        <div ref={bottomRef} />
      </div>

      <form onSubmit={handleSubmit} className="mt-3">
        <div className="rounded-lg p-[2px] animate-rotate-border border-2">
          <div className="flex items-center space-x-3 bg-black rounded-lg px-3 py-2">
            <span className="text-green-500">$</span>
            <input
              autoFocus
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Type git commands (e.g. git status, git branch)"
              className="flex-1 bg-transparent outline-none text-green-400 placeholder:text-green-600/50"
            />
            <button
              type="submit"
              className="ml-2 px-3 py-1 rounded-md bg-green-600 text-black font-semibold hover:bg-green-500 transition"
            >
              Run
            </button>
          </div>
        </div>
      </form>
    </motion.div>
  );
}