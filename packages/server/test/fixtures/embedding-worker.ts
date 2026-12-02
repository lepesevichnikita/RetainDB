/**
 * Stand-in for the native embedding process.
 *
 * The production worker owns the ONNX model; this fixture owns only the IPC
 * contract, so the client can be exercised without loading a model. Each text
 * maps to a tiny vector whose first value is the text length, which makes a
 * mismatched response visible in an assertion.
 */
import { appendFileSync } from "node:fs";

// A supervisor test needs the real pids to prove the previous child is gone.
const pidFile = process.env.RETAINDB_FIXTURE_PID_FILE;
if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

if (process.env.RETAINDB_FIXTURE_EXIT_IMMEDIATELY === "1") process.exit(1);

/** Inferences running at this instant; serialised work never exceeds one. */
let inFlight = 0;

process.on("message", (message: any) => {
  if (!message || typeof message.id !== "string") return;
  const { id, texts, query, passages } = message;
  if (Array.isArray(passages) && typeof query === "string") {
    process.send?.({ id, scores: passages.map((passage: string) => passage.length / 100) });
    return;
  }
  if (!Array.isArray(texts)) return;
  if (texts[0] === "explode") {
    process.send?.({ id, error: "fixture inference failed" });
    return;
  }
  if (texts[0] === "hang") return;
  // Track how many inferences are running at once: a vector's first value is
  // that count for the "observe" probe, so an overlap is visible in the reply.
  inFlight += 1;
  const overlap = inFlight;
  const respond = () => {
    inFlight -= 1;
    // The model name travels with the vectors, as the real worker does: without
    // it a captured chunk is stored without an embedding_model label.
    process.send?.({ id, vectors: texts.map((text: string) => (text === "observe" ? [overlap, 1] : [text.length, 1])), model: "fixture/model" });
  };
  if (texts[0] === "observe") setTimeout(respond, 100);
  else if (texts[0] === "slow") setTimeout(respond, 150);
  else respond();
});
