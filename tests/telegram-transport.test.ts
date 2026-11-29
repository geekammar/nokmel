import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  classifyErrorToSafeDiagnostic,
  createFakeTelegramTransport,
  createFetchTelegramTransport,
  formatSafeDiagnostic,
  sanitizeTelegramError,
  StandardExecutionDeadline,
} from "@/lib/telegram/transport";
import { splitMessageText } from "@/lib/telegram/catalog-journey";
import {
  BudgetExceededError,
  FencingRejectedError,
  TelegramTransportError,
} from "@/lib/telegram/types";

describe("telegram transport and error sanitization", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("redacts bot token and API URLs from error messages", () => {
    const rawToken = "123456789:ABCdefGHIjklMNOpqrSTUvwxYZ";
    const errorWithToken = new Error(
      `Failed to fetch https://api.telegram.org/bot${rawToken}/sendMessage: 500 Internal Server Error`,
    );

    const sanitized = sanitizeTelegramError(errorWithToken, rawToken);

    expect(sanitized).not.toContain(rawToken);
    expect(sanitized).toContain("[REDACTED_BOT_TOKEN]");
  });

  it("redacts database connection strings and bearer tokens", () => {
    const errorWithDb = new Error(
      "Query failed: postgresql://admin:super_secret_pw@ep-example.neon.tech/main?sslmode=require Bearer secret-12345",
    );
    const sanitized = sanitizeTelegramError(errorWithDb);

    expect(sanitized).not.toContain("super_secret_pw");
    expect(sanitized).toContain("[REDACTED_DB_URL]");
    expect(sanitized).toContain("Bearer [REDACTED]");
  });

  it("handles string errors and strips bot url patterns even without token provided", () => {
    const rawError =
      "Request to https://api.telegram.org/bot987654321:XYZ_secret_key/answerCallbackQuery failed";
    const sanitized = sanitizeTelegramError(rawError);

    expect(sanitized).not.toContain("987654321:XYZ_secret_key");
    expect(sanitized).toContain("[REDACTED_BOT_TOKEN]");
  });

  it("captures calls and simulates errors in fake transport", async () => {
    const fake = createFakeTelegramTransport();

    const sendRes = await fake.sendMessage({
      chatId: 12345,
      text: "Hello",
      replyMarkup: { inline_keyboard: [[{ text: "Tap", callback_data: "home" }]] },
    });

    expect(sendRes.ok).toBe(true);
    expect(fake.sentMessages).toHaveLength(1);
    expect(fake.sentMessages[0].text).toBe("Hello");

    const editRes = await fake.editMessageText({
      chatId: 12345,
      messageId: 1001,
      text: "Updated",
    });
    expect(editRes.ok).toBe(true);
    expect(fake.editedMessages).toHaveLength(1);
    expect(fake.editedMessages[0].text).toBe("Updated");

    const answerRes = await fake.answerCallbackQuery({
      callbackQueryId: "cb_1",
      text: "Alert",
      showAlert: true,
    });
    expect(answerRes.ok).toBe(true);
    expect(fake.answeredCallbacks).toHaveLength(1);

    // Simulated failure
    fake.failSendWith = "Network Timeout";
    fake.failSendKind = "timeout";
    const failedSend = await fake.sendMessage({ chatId: 12345, text: "Fail" });
    expect(failedSend.ok).toBe(false);
    expect(failedSend.error).toBe("Network Timeout");
    expect(failedSend.errorKind).toBe("timeout");

    // Simulated callback answer failure with query is too old
    fake.failAnswerWith = "Bad Request: query is too old";
    const failedAnswer = await fake.answerCallbackQuery({ callbackQueryId: "cb_expired" });
    expect(failedAnswer.ok).toBe(false);
    expect(failedAnswer.errorKind).toBe("callback_expired");

    fake.clear();
    expect(fake.sentMessages).toHaveLength(0);
    expect(fake.failSendWith).toBeUndefined();
  });

  it("enforces Telegram payload limits in fake transport", async () => {
    const fake = createFakeTelegramTransport();

    // Text exceeds 4096 characters
    const overlongText = "A".repeat(4097);
    const textRes = await fake.sendMessage({ chatId: 123, text: overlongText });
    expect(textRes.ok).toBe(false);
    expect(textRes.error).toContain("exceeds Telegram limit of 4096 characters");

    // Callback data exceeds 64 UTF-8 bytes
    const overlongCallback = "B".repeat(65);
    const cbRes = await fake.sendMessage({
      chatId: 123,
      text: "Valid text",
      replyMarkup: {
        inline_keyboard: [[{ text: "Btn", callback_data: overlongCallback }]],
      },
    });
    expect(cbRes.ok).toBe(false);
    expect(cbRes.error).toContain("exceeds Telegram limit of 64 bytes");
  });

  describe("createFetchTelegramTransport", () => {
    const token = "dummy-token";

    it("classifies HTTP 429 rate limiting with retry_after parameter", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 8",
            parameters: { retry_after: 8 },
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.sendMessage({ chatId: 123, text: "Hello" });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("rate_limited");
      expect(res.retryAfterSeconds).toBe(8);
    });

    it("treats 400 'message is not modified' as a successful no-op on editMessageText", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description:
              "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.editMessageText({
        chatId: 123,
        messageId: 456,
        text: "Same content",
      });

      expect(res.ok).toBe(true);
      expect(res.messageId).toBe(456);
    });

    it("classifies 400 'message can't be edited' as not_editable", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message can't be edited",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.editMessageText({
        chatId: 123,
        messageId: 456,
        text: "Edited",
      });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("not_editable");
    });

    it("handles non-JSON error response bodies (e.g. 502 Bad Gateway HTML)", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => "<html><body>502 Bad Gateway</body></html>",
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.sendMessage({ chatId: 123, text: "Ping" });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("api_error");
      expect(res.error).toContain("502");
    });

    it("classifies TimeoutError / AbortError as timeout", async () => {
      const timeoutError = new Error("The operation was aborted due to timeout");
      timeoutError.name = "TimeoutError";
      globalThis.fetch = vi.fn().mockRejectedValue(timeoutError);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.sendMessage({ chatId: 123, text: "Ping" });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("timeout");
    });

    it("classifies 400 'query is too old' on answerCallbackQuery as callback_expired", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description:
              "Bad Request: query is too old and response timeout expired or query id is invalid",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.answerCallbackQuery({ callbackQueryId: "cb_expired_1" });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("callback_expired");
      expect(res.error).toContain("query is too old");
    });

    it("does not classify 400 'query is too old' on sendMessage or editMessageText as callback_expired", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: query is too old",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const sendRes = await transport.sendMessage({ chatId: 123, text: "test" });
      expect(sendRes.ok).toBe(false);
      expect(sendRes.errorKind).toBe("api_error");

      const editRes = await transport.editMessageText({
        chatId: 123,
        messageId: 456,
        text: "test",
      });
      expect(editRes.ok).toBe(false);
      expect(editRes.errorKind).toBe("api_error");
    });

    it("classifies other 400 errors on answerCallbackQuery as api_error", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: query ID invalid",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport(token);
      const res = await transport.answerCallbackQuery({ callbackQueryId: "cb_invalid_1" });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("api_error");
    });
  });

  describe("splitMessageText - Content Preservation and Surrogate Safety", () => {
    it("returns a single chunk when text is <= 4096 code units", () => {
      const short = "Hello, world!";
      expect(splitMessageText(short)).toEqual([short]);

      const exact = "X".repeat(4096);
      expect(splitMessageText(exact)).toEqual([exact]);
    });

    it("splits long text preserving complete content without dropping characters", () => {
      // 10,000 characters composed of paragraphs
      const p1 = "A".repeat(3000);
      const p2 = "B".repeat(3000);
      const p3 = "C".repeat(4000);
      const fullText = `${p1}\n\n${p2}\n\n${p3}`;

      const chunks = splitMessageText(fullText);
      expect(chunks.length).toBeGreaterThan(1);

      // Every chunk must be <= 4096
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(4096);
      }

      // Reconstructed content matches original exactly
      expect(chunks.join("")).toBe(fullText);
    });

    it("prefers splitting on paragraph then line then space boundaries", () => {
      const part1 = "Section 1 content with several words.";
      const part2 = "Section 2 content with several other words.";
      const longPart = "D".repeat(4050);
      const text = `${longPart}\n\n${part1}\n${part2}`;

      const chunks = splitMessageText(text);
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toBe(`${longPart}\n\n`);
      expect(chunks[1]).toBe(`${part1}\n${part2}`);
      expect(chunks.join("")).toBe(text);
    });

    it("handles Arabic text and UTF-16 surrogate pairs (emojis) at chunk boundaries safely", () => {
      const prefix = "مرحبا بالعالم ".repeat(250); // Arabic text
      const emoji = "🌟🎉🚀"; // surrogate pairs
      const suffix = " نهاية النص التفصيلي";
      const fullText = prefix + emoji + suffix;

      const chunks = splitMessageText(fullText, 4000);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(4000);
        // Ensure no chunk ends with a lone high surrogate
        const lastCode = chunk.charCodeAt(chunk.length - 1);
        expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
      }
      expect(chunks.join("")).toBe(fullText);
    });
  });

  describe("StandardExecutionDeadline and Budget Enforcement", () => {
    it("reports remainingMs and tracks expiration", async () => {
      let currentTime = 1000;
      const fakeClock = () => currentTime;

      const deadline = new StandardExecutionDeadline(500, fakeClock);
      expect(deadline.getRemainingMs()).toBe(500);
      expect(deadline.isExpired()).toBe(false);

      currentTime += 200;
      expect(deadline.getRemainingMs()).toBe(300);
      expect(deadline.isExpired()).toBe(false);

      currentTime += 350; // Total 550 elapsed > 500 budget
      expect(deadline.getRemainingMs()).toBe(0);
      expect(deadline.isExpired()).toBe(true);
      expect(() => deadline.checkOrThrow()).toThrow(BudgetExceededError);
    });

    it("fake transport refuses outbound calls when deadline is expired", async () => {
      let fakeTime = 1000;
      const deadline = new StandardExecutionDeadline(100, () => fakeTime);
      fakeTime = 1200; // now expired!
      const fake = createFakeTelegramTransport();
      fake.deadline = deadline;

      await expect(fake.sendMessage({ chatId: 123, text: "Hi" })).rejects.toThrow(
        BudgetExceededError,
      );
      await expect(
        fake.editMessageText({ chatId: 123, messageId: 1, text: "Edit" }),
      ).rejects.toThrow(BudgetExceededError);
      await expect(
        fake.answerCallbackQuery({ callbackQueryId: "cb1" }),
      ).rejects.toThrow(BudgetExceededError);
    });
  });

  describe("Safe Diagnostic Formatting & Classification", () => {
    it("formats safe diagnostics without arbitrary strings or sensitive data", () => {
      expect(formatSafeDiagnostic({ category: "timeout" })).toBe("category=timeout");
      expect(formatSafeDiagnostic({ category: "network_error" })).toBe("category=network_error");
      expect(
        formatSafeDiagnostic({
          category: "rate_limited",
          httpStatus: 429,
          retryAfterSeconds: 15,
        }),
      ).toBe("category=rate_limited;status=429;retry_after=15");
      expect(formatSafeDiagnostic({ category: "budget_exceeded" })).toBe("category=budget_exceeded");
      expect(formatSafeDiagnostic({ category: "fencing_rejected" })).toBe("category=fencing_rejected");
    });

    it("classifies error types into correct safe categories", () => {
      const transportRateLimit = new TelegramTransportError("Too many requests", {
        errorKind: "rate_limited",
        httpStatus: 429,
        retryAfterSeconds: 7,
      });
      expect(classifyErrorToSafeDiagnostic(transportRateLimit)).toEqual({
        category: "rate_limited",
        httpStatus: 429,
        retryAfterSeconds: 7,
      });

      const budgetErr = new BudgetExceededError("Time is up");
      expect(classifyErrorToSafeDiagnostic(budgetErr)).toEqual({
        category: "budget_exceeded",
      });

      const fencingErr = new FencingRejectedError("Stale worker");
      expect(classifyErrorToSafeDiagnostic(fencingErr)).toEqual({
        category: "fencing_rejected",
      });

      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      expect(classifyErrorToSafeDiagnostic(abortErr)).toEqual({
        category: "timeout",
      });

      const genericErr = new Error("Some unexpected exception with SQL");
      expect(classifyErrorToSafeDiagnostic(genericErr)).toEqual({
        category: "internal_error",
      });
    });
  });
  describe("Telegram media transport", () => {
    it("captures photo, media and reply-markup operations in the fake transport", async () => {
      const fake = createFakeTelegramTransport();

      const photo = await fake.sendPhoto({
        chatId: 123,
        photo: "https://cdn.example.test/product.jpg",
        caption: "Product card",
        replyMarkup: {
          inline_keyboard: [[{ text: "Add 1", callback_data: "ca:p:1" }]],
        },
      });
      expect(photo.ok).toBe(true);
      expect(fake.sentPhotos).toHaveLength(1);
      expect(fake.photoAttempts).toHaveLength(1);
      expect(fake.sentPhotos[0].photo).toBe(
        "https://cdn.example.test/product.jpg",
      );

      const media = await fake.editMessageMedia({
        chatId: 123,
        messageId: photo.messageId!,
        media: {
          type: "photo",
          media: "https://cdn.example.test/product.jpg",
          caption: "Updated card",
        },
      });
      expect(media.ok).toBe(true);
      expect(fake.editedMedia).toHaveLength(1);
      expect(fake.editedMedia[0].media.caption).toBe("Updated card");

      const markup = await fake.editMessageReplyMarkup({
        chatId: 123,
        messageId: photo.messageId!,
        replyMarkup: { inline_keyboard: [] },
      });
      expect(markup.ok).toBe(true);
      expect(fake.editedReplyMarkups).toHaveLength(1);

      fake.clear();
      expect(fake.sentPhotos).toHaveLength(0);
      expect(fake.photoAttempts).toHaveLength(0);
      expect(fake.editedMedia).toHaveLength(0);
      expect(fake.editedReplyMarkups).toHaveLength(0);
    });

    it("enforces the shorter media caption limit", async () => {
      const fake = createFakeTelegramTransport();

      const failed = await fake.sendPhoto({
        chatId: 123,
        photo: "https://cdn.example.test/product.jpg",
        caption: "A".repeat(1025),
      });

      expect(failed.ok).toBe(false);
      expect(failed.error).toContain("1024");
      expect(fake.photoAttempts[0].ok).toBe(false);
      expect(fake.sentPhotos).toHaveLength(0);
    });

    it("posts sendPhoto, editMessageMedia and editMessageReplyMarkup", async () => {
      const token = "media-token";
      const calls: Array<{ method: string; body: Record<string, unknown> }> = [];

      globalThis.fetch = vi.fn().mockImplementation(async (url, init) => {
        calls.push({
          method: String(url).split("/").at(-1) ?? "",
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ ok: true, result: { message_id: 77 } }),
        } as unknown as Response;
      });

      const transport = createFetchTelegramTransport(token);

      const entities = [{ type: "bold" as const, offset: 0, length: 7 }];
      await transport.sendMessage({ chatId: 123, text: "Product card", entities });
      await transport.editMessageText({ chatId: 123, messageId: 77, text: "Updated card", entities });

      const sent = await transport.sendPhoto({
        chatId: 123,
        photo: "https://cdn.example.test/product.jpg",
        caption: "Product card",
        captionEntities: entities,
        replyMarkup: {
          inline_keyboard: [[{ text: "Add 1", callback_data: "ca:p:1", style: "success" }]],
        },
      });
      expect(sent.ok).toBe(true);
      expect(sent.messageId).toBe(77);

      const media = await transport.editMessageMedia({
        chatId: 123,
        messageId: 77,
        media: {
          type: "photo",
          media: "https://cdn.example.test/product.jpg",
          caption: "Updated card",
          caption_entities: entities,
        },
      });
      expect(media.ok).toBe(true);

      const markup = await transport.editMessageReplyMarkup({
        chatId: 123,
        messageId: 77,
        replyMarkup: { inline_keyboard: [] },
      });
      expect(markup.ok).toBe(true);

      expect(calls.map((call) => call.method)).toEqual([
        "sendMessage",
        "editMessageText",
        "sendPhoto",
        "editMessageMedia",
        "editMessageReplyMarkup",
      ]);
      expect(calls[0].body.entities).toEqual(entities);
      expect(calls[1].body.entities).toEqual(entities);
      expect(calls[2].body.caption_entities).toEqual(entities);
      expect(calls[2].body.photo).toBe(
        "https://cdn.example.test/product.jpg",
      );
      expect(calls[2].body.caption).toBe("Product card");
      expect(calls[2].body.reply_markup).toEqual({
        inline_keyboard: [[{ text: "Add 1", callback_data: "ca:p:1", style: "success" }]],
      });
      expect(calls[3].body.media).toMatchObject({
        type: "photo",
        caption: "Updated card",
        caption_entities: entities,
      });
      expect(calls[4].body.reply_markup).toEqual({ inline_keyboard: [] });
    });

    it.each([200, 400, 429, 502])("handles a rich review edit returning HTTP %i", async (status) => {
      const calls: Array<Record<string, unknown>> = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        const responseStatus = calls.length === 1 ? status : 200;
        return new Response(JSON.stringify(responseStatus === 200
          ? { ok: true, result: { message_id: 77 } }
          : { ok: false, description: "Rich content unavailable" }), {
          status: responseStatus,
        });
      });

      const richMessage = {
        html: "<h2>راجع طلبك</h2>",
        is_rtl: true,
        skip_entity_detection: true as const,
      };
      const replyMarkup = { inline_keyboard: [[{ text: "Confirm", callback_data: "confirm" }]] };
      const result = await createFetchTelegramTransport("test-token").editMessageText({
        chatId: 123, messageId: 77, text: "Review order", richMessage, replyMarkup,
      });

      expect(calls[0]).toEqual({
        chat_id: 123, message_id: 77, rich_message: richMessage, reply_markup: replyMarkup,
      });
      expect(calls).toHaveLength(status === 400 ? 2 : 1);
      expect(result.ok).toBe(status === 200 || status === 400);
      if (status === 400) {
        expect(calls[1]).toEqual({
          chat_id: 123, message_id: 77, text: "Review order", reply_markup: replyMarkup,
        });
      }
    });

    it("classifies a missing media message as not_editable", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            ok: false,
            error_code: 400,
            description:
              "Bad Request: There is no media in the message to edit",
          }),
      } as unknown as Response);

      const transport = createFetchTelegramTransport("media-token");
      const res = await transport.editMessageMedia({
        chatId: 123,
        messageId: 456,
        media: {
          type: "photo",
          media: "https://cdn.example.test/product.jpg",
          caption: "Card",
        },
      });

      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe("not_editable");
    });
  });

  describe("Telegram Button Payload Validation", () => {
    it("rejects button combining url and callback_data", async () => {
      const fake = createFakeTelegramTransport();
      const res = await fake.sendMessage({
        chatId: 123,
        text: "Test",
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: "Invalid Button",
                url: "https://example.com",
                callback_data: "home",
              },
            ],
          ],
        },
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("Button representation cannot combine url and callback_data");
    });

    it("rejects button with neither url nor callback_data", async () => {
      const fake = createFakeTelegramTransport();
      const res = await fake.sendMessage({
        chatId: 123,
        text: "Test",
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: "No Action Button",
              },
            ],
          ],
        },
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("Button must have either url or callback_data");
    });

    it("accepts valid URL buttons without callback_data", async () => {
      const fake = createFakeTelegramTransport();
      const res = await fake.sendMessage({
        chatId: 123,
        text: "Test",
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: "Open Link",
                url: "https://example.com/info",
              },
            ],
          ],
        },
      });
      expect(res.ok).toBe(true);
      expect(fake.sentMessages[0].replyMarkup?.inline_keyboard[0][0].url).toBe(
        "https://example.com/info",
      );
      expect(
        fake.sentMessages[0].replyMarkup?.inline_keyboard[0][0].callback_data,
      ).toBeUndefined();
    });
  });
});
