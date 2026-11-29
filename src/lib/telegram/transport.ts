import type {
  ExecutionDeadline,
  SafeDiagnostic,
  TelegramAnswerResult,
  TelegramErrorKind,
  TelegramInlineKeyboardMarkup,
  TelegramInputMediaPhoto,
  TelegramReplyMarkup,
  TelegramSendResult,
  TelegramTextEntity,
  TelegramTransport,
} from "./types";
import {
  BudgetExceededError,
  FencingRejectedError,
  TelegramTransportError,
} from "./types";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
export const TELEGRAM_MAX_CAPTION_CHARS = 1024;
export const TELEGRAM_MAX_CALLBACK_BYTES = 64;

/**
 * Standard execution deadline tracker.
 */
export class StandardExecutionDeadline implements ExecutionDeadline {
  private readonly endTimestamp: number;
  private readonly nowFn: () => number;

  constructor(budgetMs: number, nowFn: () => number = Date.now) {
    this.nowFn = nowFn;
    this.endTimestamp = nowFn() + budgetMs;
  }

  getRemainingMs(): number {
    return Math.max(0, this.endTimestamp - this.nowFn());
  }

  isExpired(): boolean {
    return this.getRemainingMs() <= 0;
  }

  checkOrThrow(): void {
    if (this.isExpired()) {
      throw new BudgetExceededError("Execution budget exceeded before completing work");
    }
  }
}

/**
 * Formats a safe diagnostic descriptor using an allowlisted schema.
 * Never includes raw exception messages, query strings, SQL statements, or customer text.
 */
export function formatSafeDiagnostic(diagnostic: SafeDiagnostic): string {
  const parts: string[] = [`category=${diagnostic.category}`];
  if (typeof diagnostic.httpStatus === "number" && Number.isInteger(diagnostic.httpStatus)) {
    parts.push(`status=${diagnostic.httpStatus}`);
  }
  if (
    typeof diagnostic.retryAfterSeconds === "number" &&
    Number.isInteger(diagnostic.retryAfterSeconds)
  ) {
    parts.push(`retry_after=${diagnostic.retryAfterSeconds}`);
  }
  return parts.join(";");
}

/**
 * Classifies any caught exception into an allowlisted safe diagnostic descriptor.
 */
export function classifyErrorToSafeDiagnostic(err: unknown): SafeDiagnostic {
  if (err instanceof TelegramTransportError) {
    return {
      category: err.errorKind,
      httpStatus: err.httpStatus ?? (err.errorKind === "rate_limited" ? 429 : undefined),
      retryAfterSeconds: err.retryAfterSeconds,
    };
  }
  if (err instanceof BudgetExceededError) {
    return { category: "budget_exceeded" };
  }
  if (err instanceof FencingRejectedError) {
    return { category: "fencing_rejected" };
  }
  if (err instanceof Error) {
    if (err.name === "BudgetExceededError") return { category: "budget_exceeded" };
    if (err.name === "FencingRejectedError") return { category: "fencing_rejected" };
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return { category: "timeout" };
    }
    if (err.name === "RabetDataError") {
      return { category: "db_error" };
    }
  }
  return { category: "internal_error" };
}

/**
 * Strips Telegram bot tokens, database URLs, and sensitive secrets from error messages
 * to ensure sensitive credentials are never logged or leaked.
 */
export function sanitizeTelegramError(
  error: unknown,
  sensitiveSecrets?: string | Array<string | undefined>,
): string {
  let message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";

  const secretsList = Array.isArray(sensitiveSecrets)
    ? sensitiveSecrets
    : sensitiveSecrets
      ? [sensitiveSecrets]
      : [];

  for (const secret of secretsList) {
    if (secret && typeof secret === "string" && secret.trim().length > 0) {
      message = message.replaceAll(secret, "[REDACTED_BOT_TOKEN]");
    }
  }

  // Strip standard Telegram bot URL token patterns e.g. /bot12345:AAAA/
  message = message.replace(/\/bot[0-9]+:[a-zA-Z0-9_-]+/g, "/bot[REDACTED_BOT_TOKEN]");

  // Strip database connection strings
  message = message.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_DB_URL]");

  // Strip bearer tokens
  message = message.replace(/bearer\s+[a-zA-Z0-9._-]+/gi, "Bearer [REDACTED]");

  return message.slice(0, 300);
}

interface TelegramApiResponse<T = unknown> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

export function classifyHttpError(
  status: number,
  data?: TelegramApiResponse,
  method?: string,
): { errorKind: TelegramErrorKind; retryAfterSeconds?: number } {
  const desc = (data?.description ?? "").toLowerCase();

  if (status === 429 || data?.parameters?.retry_after !== undefined) {
    return {
      errorKind: "rate_limited",
      retryAfterSeconds: data?.parameters?.retry_after,
    };
  }

  if (status === 403) {
    const isBlocked =
      desc.includes("bot was blocked by the user") ||
      desc.includes("user is deactivated") ||
      desc.includes("bot can't initiate conversation");
    if (isBlocked) {
      return { errorKind: "blocked" };
    }
  }

  if (desc.includes("message is not modified")) {
    return { errorKind: "not_modified" };
  }

  if (
    desc.includes("message can't be edited") ||
    desc.includes("message to edit not found") ||
    desc.includes("message cannot be edited") ||
    desc.includes("no media in the message to edit") ||
    desc.includes("no text in the message to edit")
  ) {
    return { errorKind: "not_editable" };
  }

  // Narrowly classify expired callback query on answerCallbackQuery ONLY
  // Telegram Bot API returns HTTP 400 with "query is too old and response timeout expired or query id is invalid"
  if (method === "answerCallbackQuery" && desc.includes("query is too old")) {
    return { errorKind: "callback_expired" };
  }

  return { errorKind: "api_error" };
}

function classifyNetworkException(err: unknown): { errorKind: TelegramErrorKind } {
  if (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return { errorKind: "timeout" };
  }
  return { errorKind: "network_error" };
}

export interface FetchTelegramTransportOptions {
  timeoutMs?: number;
  deadline?: ExecutionDeadline;
}

/**
 * Creates a real HTTP transport for communicating with the official Telegram Bot API via fetch.
 */
export function createFetchTelegramTransport(
  botToken: string,
  options?: FetchTelegramTransportOptions,
): TelegramTransport {
  if (!botToken || typeof botToken !== "string" || botToken.trim().length === 0) {
    throw new Error("Cannot create Telegram transport: TELEGRAM_BOT_TOKEN is missing or empty.");
  }

  const baseUrl = `https://api.telegram.org/bot${botToken}`;
  const defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const deadline = options?.deadline;

  async function postTelegram<T>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<
    | { ok: true; result?: T }
    | { ok: false; error: string; errorKind: TelegramErrorKind; httpStatus?: number; retryAfterSeconds?: number }
  > {
    if (deadline) {
      deadline.checkOrThrow();
    }

    const remainingMs = deadline ? deadline.getRemainingMs() : defaultTimeoutMs;
    const effectiveTimeout = Math.min(defaultTimeoutMs, remainingMs);
    if (effectiveTimeout <= 0) {
      throw new BudgetExceededError("Execution budget exceeded before initiating Telegram request");
    }

    try {
      const res = await fetch(`${baseUrl}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(effectiveTimeout),
      });

      let data: TelegramApiResponse<T> | undefined;
      try {
        const text = await res.text();
        if (text) {
          data = JSON.parse(text) as TelegramApiResponse<T>;
        }
      } catch {
        // Body was not valid JSON (e.g. 502 Bad Gateway HTML)
      }

      if (!res.ok || !data?.ok) {
        const desc = data?.description ?? `HTTP ${res.status}`;
        const classification = classifyHttpError(res.status, data, method);

        // Special case: "message is not modified" on editMessageText is treated as success
        if (classification.errorKind === "not_modified") {
          return { ok: true, result: data?.result };
        }

        return {
          ok: false,
          error: sanitizeTelegramError(desc, botToken),
          errorKind: classification.errorKind,
          httpStatus: res.status,
          retryAfterSeconds: classification.retryAfterSeconds,
        };
      }

      return { ok: true, result: data.result };
    } catch (err) {
      if (deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget expired during request");
      }
      const classification = classifyNetworkException(err);
      return {
        ok: false,
        error: sanitizeTelegramError(err, botToken),
        errorKind: classification.errorKind,
      };
    }
  }

  return {
    async sendMessage({ chatId, text, entities, replyMarkup }): Promise<TelegramSendResult> {
      const check = validatePayloadLimits(text, replyMarkup);
      if (!check.ok) {
        return check;
      }

      const body: Record<string, unknown> = {
        chat_id: chatId,
        text,
      };
      if (entities?.length) body.entities = entities;
      if (replyMarkup) {
        body.reply_markup = replyMarkup;
      }

      const res = await postTelegram<{ message_id?: number }>("sendMessage", body);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          httpStatus: res.httpStatus,
          retryAfterSeconds: res.retryAfterSeconds,
          isBlocked: res.errorKind === "blocked",
        };
      }

      return {
        ok: true,
        messageId: res.result?.message_id,
      };
    },

    async sendPhoto({ chatId, photo, caption, captionEntities, replyMarkup }): Promise<TelegramSendResult> {
      const check = validateCaptionLimits(caption, replyMarkup);
      if (!check.ok) {
        return check;
      }

      const body: Record<string, unknown> = {
        chat_id: chatId,
        photo,
      };
      if (caption) {
        body.caption = caption;
      }
      if (captionEntities?.length) body.caption_entities = captionEntities;
      if (replyMarkup) {
        body.reply_markup = replyMarkup;
      }

      const res = await postTelegram<{ message_id?: number }>("sendPhoto", body);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          httpStatus: res.httpStatus,
          retryAfterSeconds: res.retryAfterSeconds,
          isBlocked: res.errorKind === "blocked",
        };
      }

      return {
        ok: true,
        messageId: res.result?.message_id,
      };
    },

    async editMessageText({ chatId, messageId, text, entities, richMessage, replyMarkup }): Promise<TelegramSendResult> {
      const check = validatePayloadLimits(text, replyMarkup);
      if (!check.ok) {
        return check;
      }

      const body: Record<string, unknown> = {
        chat_id: chatId,
        message_id: messageId,
        text,
      };
      if (entities?.length) body.entities = entities;
      if (replyMarkup) {
        body.reply_markup = replyMarkup;
      }

      const edit = (payload: Record<string, unknown>) =>
        postTelegram<{ message_id?: number }>("editMessageText", payload);

      let res = richMessage
        ? await edit({
            chat_id: chatId,
            message_id: messageId,
            rich_message: richMessage,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          })
        : await edit(body);

      // A rejected rich edit can safely fall back on the same message. Avoid
      // a second edit when delivery is ambiguous or Telegram is rate limiting.
      if (richMessage && !res.ok && res.httpStatus === 400 && res.errorKind !== "rate_limited") {
        res = await edit(body);
      }
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }

      return {
        ok: true,
        messageId: res.result?.message_id ?? messageId,
      };
    },

    async editMessageMedia({ chatId, messageId, media, replyMarkup }): Promise<TelegramSendResult> {
      const check = validateCaptionLimits(media.caption, replyMarkup);
      if (!check.ok) {
        return check;
      }

      const body: Record<string, unknown> = {
        chat_id: chatId,
        message_id: messageId,
        media,
      };
      if (replyMarkup) {
        body.reply_markup = replyMarkup;
      }

      const res = await postTelegram<{ message_id?: number }>("editMessageMedia", body);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }

      return {
        ok: true,
        messageId: res.result?.message_id ?? messageId,
      };
    },

    async editMessageReplyMarkup({ chatId, messageId, replyMarkup }): Promise<TelegramSendResult> {
      const effectiveMarkup: TelegramInlineKeyboardMarkup = replyMarkup ?? {
        inline_keyboard: [],
      };
      const check = validatePayloadLimits("", effectiveMarkup);
      if (!check.ok) {
        return check;
      }

      const body: Record<string, unknown> = {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: effectiveMarkup,
      };

      const res = await postTelegram<{ message_id?: number }>(
        "editMessageReplyMarkup",
        body,
      );
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }

      return {
        ok: true,
        messageId: res.result?.message_id ?? messageId,
      };
    },

    async answerCallbackQuery({ callbackQueryId, text, showAlert }): Promise<TelegramAnswerResult> {
      const body: Record<string, unknown> = {
        callback_query_id: callbackQueryId,
      };
      if (text) body.text = text;
      if (showAlert !== undefined) body.show_alert = showAlert;

      const res = await postTelegram<boolean>("answerCallbackQuery", body);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error,
          errorKind: res.errorKind,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }

      return { ok: true };
    },
  };
}

export interface FakeSentMessage {
  chatId: number | string;
  messageId: number;
  text: string;
  entities?: TelegramTextEntity[];
  replyMarkup?: TelegramReplyMarkup;
}

export interface FakeEditedMessage {
  chatId: number | string;
  messageId: number;
  text: string;
  entities?: TelegramTextEntity[];
  replyMarkup?: TelegramInlineKeyboardMarkup;
}

export interface FakeSentPhoto {
  chatId: number | string;
  messageId: number;
  photo: string;
  caption?: string;
  captionEntities?: TelegramTextEntity[];
  replyMarkup?: TelegramInlineKeyboardMarkup;
}

export interface FakePhotoAttempt {
  chatId: number | string;
  photo: string;
  caption?: string;
  replyMarkup?: TelegramInlineKeyboardMarkup;
  ok: boolean;
  errorKind?: TelegramErrorKind;
}

export interface FakeEditedMedia {
  chatId: number | string;
  messageId: number;
  media: TelegramInputMediaPhoto;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}

export interface FakeEditedReplyMarkup {
  chatId: number | string;
  messageId: number;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}

export interface FakeAnsweredCallback {
  callbackQueryId: string;
  text?: string;
  showAlert?: boolean;
}

export interface FakeTelegramTransport extends TelegramTransport {
  sentMessages: FakeSentMessage[];
  sentPhotos: FakeSentPhoto[];
  photoAttempts: FakePhotoAttempt[];
  editedMessages: FakeEditedMessage[];
  editedMedia: FakeEditedMedia[];
  editedReplyMarkups: FakeEditedReplyMarkup[];
  answeredCallbacks: FakeAnsweredCallback[];
  deadline?: ExecutionDeadline;
  failSendWith?: string;
  failSendKind?: TelegramErrorKind;
  failSendHttpStatus?: number;
  failSendRetryAfter?: number;
  failSendIsBlocked?: boolean;
  failPhotoWith?: string;
  failPhotoKind?: TelegramErrorKind;
  failPhotoHttpStatus?: number;
  failPhotoRetryAfter?: number;
  failPhotoIsBlocked?: boolean;
  failEditWith?: string;
  failEditKind?: TelegramErrorKind;
  failEditRetryAfter?: number;
  failMediaWith?: string;
  failMediaKind?: TelegramErrorKind;
  failMediaRetryAfter?: number;
  failReplyMarkupWith?: string;
  failReplyMarkupKind?: TelegramErrorKind;
  failReplyMarkupRetryAfter?: number;
  failAnswerWith?: string;
  failAnswerKind?: TelegramErrorKind;
  failAnswerRetryAfter?: number;
  clear(): void;
}

export function validatePayloadLimits(
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): { ok: true } | { ok: false; error: string; errorKind: TelegramErrorKind } {
  if (text.length > TELEGRAM_MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      error: `Message text exceeds Telegram limit of ${TELEGRAM_MAX_MESSAGE_CHARS} characters (received ${text.length})`,
      errorKind: "api_error",
    };
  }
  if (replyMarkup && "inline_keyboard" in replyMarkup) {
    for (const row of replyMarkup.inline_keyboard) {
      for (const btn of row) {
        if (btn.url && btn.callback_data) {
          return {
            ok: false,
            error: "Button representation cannot combine url and callback_data",
            errorKind: "api_error",
          };
        }
        if (!btn.url && !btn.callback_data) {
          return {
            ok: false,
            error: "Button must have either url or callback_data",
            errorKind: "api_error",
          };
        }
        if (btn.callback_data) {
          const byteLen = Buffer.byteLength(btn.callback_data, "utf8");
          if (byteLen > TELEGRAM_MAX_CALLBACK_BYTES) {
            return {
              ok: false,
              error: `Callback data exceeds Telegram limit of ${TELEGRAM_MAX_CALLBACK_BYTES} bytes (received ${byteLen})`,
              errorKind: "api_error",
            };
          }
        }
      }
    }
  }

  return { ok: true };
}

export function validateCaptionLimits(
  caption: string | undefined,
  replyMarkup?: TelegramReplyMarkup,
): { ok: true } | { ok: false; error: string; errorKind: TelegramErrorKind } {
  if (caption !== undefined && caption.length > TELEGRAM_MAX_CAPTION_CHARS) {
    return {
      ok: false,
      error: `Media caption exceeds Telegram limit of ${TELEGRAM_MAX_CAPTION_CHARS} characters (received ${caption.length})`,
      errorKind: "api_error",
    };
  }

  return validatePayloadLimits("", replyMarkup);
}

// Separate fake transports can serve successive webhook requests for the same
// chat. Telegram never reuses a message ID within that chat.
let nextFakeMessageId = 1000;

/**
 * Creates an in-memory fake transport for hermetic testing.
 */
export function createFakeTelegramTransport(): FakeTelegramTransport {
  const sentMessages: FakeSentMessage[] = [];
  const sentPhotos: FakeSentPhoto[] = [];
  const photoAttempts: FakePhotoAttempt[] = [];
  const editedMessages: FakeEditedMessage[] = [];
  const editedMedia: FakeEditedMedia[] = [];
  const editedReplyMarkups: FakeEditedReplyMarkup[] = [];
  const answeredCallbacks: FakeAnsweredCallback[] = [];

  const transport: FakeTelegramTransport = {
    sentMessages,
    sentPhotos,
    photoAttempts,
    editedMessages,
    editedMedia,
    editedReplyMarkups,
    answeredCallbacks,

    async sendMessage({ chatId, text, entities, replyMarkup }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failSendWith) {
        return {
          ok: false,
          error: transport.failSendWith,
          errorKind: transport.failSendKind ?? "api_error",
          httpStatus: transport.failSendHttpStatus,
          retryAfterSeconds: transport.failSendRetryAfter,
          isBlocked: transport.failSendIsBlocked ?? (transport.failSendKind === "blocked"),
        };
      }
      const check = validatePayloadLimits(text, replyMarkup);
      if (!check.ok) {
        return check;
      }
      nextFakeMessageId += 1;
      sentMessages.push({ chatId, messageId: nextFakeMessageId, text, ...(entities ? { entities } : {}), replyMarkup });
      return { ok: true, messageId: nextFakeMessageId };
    },

    async sendPhoto({ chatId, photo, caption, captionEntities, replyMarkup }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failPhotoWith) {
        const errorKind = transport.failPhotoKind ?? "api_error";
        photoAttempts.push({
          chatId,
          photo,
          caption,
          replyMarkup,
          ok: false,
          errorKind,
        });
        return {
          ok: false,
          error: transport.failPhotoWith,
          errorKind,
          httpStatus: transport.failPhotoHttpStatus,
          retryAfterSeconds: transport.failPhotoRetryAfter,
          isBlocked:
            transport.failPhotoIsBlocked ?? (errorKind === "blocked"),
        };
      }
      const check = validateCaptionLimits(caption, replyMarkup);
      if (!check.ok) {
        photoAttempts.push({
          chatId,
          photo,
          caption,
          replyMarkup,
          ok: false,
          errorKind: check.errorKind,
        });
        return check;
      }
      nextFakeMessageId += 1;
      photoAttempts.push({ chatId, photo, caption, replyMarkup, ok: true });
      sentPhotos.push({
        chatId,
        messageId: nextFakeMessageId,
        photo,
        caption,
        ...(captionEntities ? { captionEntities } : {}),
        replyMarkup,
      });
      return { ok: true, messageId: nextFakeMessageId };
    },

    async editMessageText({ chatId, messageId, text, entities, replyMarkup }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failEditWith) {
        return {
          ok: false,
          error: transport.failEditWith,
          errorKind: transport.failEditKind ?? "api_error",
          retryAfterSeconds: transport.failEditRetryAfter,
        };
      }
      const check = validatePayloadLimits(text, replyMarkup);
      if (!check.ok) {
        return check;
      }
      editedMessages.push({ chatId, messageId, text, ...(entities ? { entities } : {}), replyMarkup });
      return { ok: true, messageId };
    },

    async editMessageMedia({ chatId, messageId, media, replyMarkup }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failMediaWith) {
        return {
          ok: false,
          error: transport.failMediaWith,
          errorKind: transport.failMediaKind ?? "api_error",
          retryAfterSeconds: transport.failMediaRetryAfter,
        };
      }
      const check = validateCaptionLimits(media.caption, replyMarkup);
      if (!check.ok) {
        return check;
      }
      editedMedia.push({ chatId, messageId, media, replyMarkup });
      return { ok: true, messageId };
    },

    async editMessageReplyMarkup({ chatId, messageId, replyMarkup }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failReplyMarkupWith) {
        return {
          ok: false,
          error: transport.failReplyMarkupWith,
          errorKind: transport.failReplyMarkupKind ?? "api_error",
          retryAfterSeconds: transport.failReplyMarkupRetryAfter,
        };
      }
      const effectiveMarkup: TelegramInlineKeyboardMarkup = replyMarkup ?? {
        inline_keyboard: [],
      };
      const check = validatePayloadLimits("", effectiveMarkup);
      if (!check.ok) {
        return check;
      }
      editedReplyMarkups.push({
        chatId,
        messageId,
        replyMarkup: effectiveMarkup,
      });
      return { ok: true, messageId };
    },

    async answerCallbackQuery({ callbackQueryId, text, showAlert }) {
      if (transport.deadline?.isExpired()) {
        throw new BudgetExceededError("Execution budget exceeded in fake transport");
      }
      if (transport.failAnswerWith) {
        let errorKind = transport.failAnswerKind;
        if (!errorKind) {
          const lower = transport.failAnswerWith.toLowerCase();
          if (lower.includes("query is too old")) {
            errorKind = "callback_expired";
          } else {
            errorKind = "api_error";
          }
        }
        return {
          ok: false,
          error: transport.failAnswerWith,
          errorKind,
          retryAfterSeconds: transport.failAnswerRetryAfter,
        };
      }
      answeredCallbacks.push({ callbackQueryId, text, showAlert });
      return { ok: true };
    },

    clear() {
      sentMessages.length = 0;
      sentPhotos.length = 0;
      photoAttempts.length = 0;
      editedMessages.length = 0;
      editedMedia.length = 0;
      editedReplyMarkups.length = 0;
      answeredCallbacks.length = 0;
      transport.deadline = undefined;
      transport.failSendWith = undefined;
      transport.failSendKind = undefined;
      transport.failSendHttpStatus = undefined;
      transport.failSendRetryAfter = undefined;
      transport.failSendIsBlocked = undefined;
      transport.failPhotoWith = undefined;
      transport.failPhotoKind = undefined;
      transport.failPhotoHttpStatus = undefined;
      transport.failPhotoRetryAfter = undefined;
      transport.failPhotoIsBlocked = undefined;
      transport.failEditWith = undefined;
      transport.failEditKind = undefined;
      transport.failEditRetryAfter = undefined;
      transport.failMediaWith = undefined;
      transport.failMediaKind = undefined;
      transport.failMediaRetryAfter = undefined;
      transport.failReplyMarkupWith = undefined;
      transport.failReplyMarkupKind = undefined;
      transport.failReplyMarkupRetryAfter = undefined;
      transport.failAnswerWith = undefined;
      transport.failAnswerKind = undefined;
      transport.failAnswerRetryAfter = undefined;
    },
  };

  return transport;
}
