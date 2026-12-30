import { describe, expect, test } from "bun:test";
import { createSSEStream } from "../helpers";
import type { CanonicalStreamChunk } from "../types";

const encoder = new TextEncoder();

/** A body whose pieces arrive in separate reads. */
function bodyOf(
  pieces: string[],
  opts: { close?: boolean; onCancel?: () => void } = {},
): Response {
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(1);
        const piece = pieces[i++];
        if (piece !== undefined) controller.enqueue(encoder.encode(piece));
        else if (opts.close !== false) controller.close();
        else await new Promise(() => {});
      },
      cancel: opts.onCancel,
    }),
  );
}

/** Emits `text` fields, throws on `error`, ignores everything else. */
function read(res: Response): ReadableStream<CanonicalStreamChunk> {
  return createSSEStream(res, (parsed, controller) => {
    if (parsed.error) throw new Error(String(parsed.error));
    if (parsed.text) controller.enqueue({ delta: String(parsed.text) });
  });
}

async function drain(
  stream: ReadableStream<CanonicalStreamChunk>,
): Promise<{ text: string; error?: string }> {
  const reader = stream.getReader();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text };
      text += value.delta ?? "";
      // A slow consumer: an early stream error would drop queued chunks.
      await Bun.sleep(2);
    }
  } catch (err) {
    return { text, error: (err as Error).message };
  }
}

describe("createSSEStream", () => {
  test("keeps reading past events that produce no output", async () => {
    const res = bodyOf([
      "event: message_start\n",
      'data: {"type":"message_start"}\n\n',
      'data: {"type":"ping"}\n\n',
      'data: {"text":"a"}\n\n',
      'data: {"type":"ping"}\n\n',
      'data: {"text":"b"}\n\n',
      'data: {"type":"stop"}\n\n',
    ]);
    expect(await drain(read(res))).toEqual({ text: "ab" });
  }, 2000);

  test("joins a JSON line split over several reads", async () => {
    const res = bodyOf(['data: {"te', 'xt":"he', 'llo"}', "\n\n"]);
    expect(await drain(read(res))).toEqual({ text: "hello" });
  }, 2000);

  test("accepts data: without a space, bare JSON and an unterminated tail", async () => {
    const res = bodyOf([
      'data:{"text":"a"}\n{"text":"b"}\n',
      "data: {broken\n",
      'data: {"text":"c"}',
    ]);
    expect(await drain(read(res))).toEqual({ text: "abc" });
  }, 2000);

  test("ends at [DONE] even when the upstream keeps the socket open", async () => {
    let cancelled = false;
    const res = bodyOf(['data: {"text":"a"}\n\n', "data: [DONE]\n\n"], {
      close: false,
      onCancel: () => {
        cancelled = true;
      },
    });
    expect(await drain(read(res))).toEqual({ text: "a" });
    expect(cancelled).toBe(true);
  }, 2000);

  test("delivers the text before an in-band error, then fails", async () => {
    let cancelled = false;
    const res = bodyOf(
      [
        'data: {"text":"a"}\n\ndata: {"text":"b"}\n\ndata: {"error":"boom"}\n\n',
      ],
      {
        close: false,
        onCancel: () => {
          cancelled = true;
        },
      },
    );
    expect(await drain(read(res))).toEqual({ text: "ab", error: "boom" });
    expect(cancelled).toBe(true);
  }, 2000);

  test("cancelling stops the upstream read", async () => {
    let cancelled = false;
    const res = bodyOf(['data: {"text":"a"}\n\n'], {
      close: false,
      onCancel: () => {
        cancelled = true;
      },
    });
    const reader = read(res).getReader();
    await reader.read();
    await reader.cancel("client gone");
    expect(cancelled).toBe(true);
  }, 2000);
});
