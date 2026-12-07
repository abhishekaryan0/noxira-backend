import { ApiError } from "../../utils/api-error.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";

export interface TelegramBotUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
  supports_inline_queries?: boolean;
}

export interface TelegramWebhookInfo {
  url: string;
  has_custom_certificate: boolean;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  max_connections?: number;
  allowed_updates?: string[];
}

export interface TelegramSentMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
}

export interface TelegramFileInfo {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

function mapTelegramBotApiError(status: number, description: string, retryAfter?: number): ApiError {
  const lower = description.toLowerCase();

  if (status === 401 || lower.includes("unauthorized") || lower.includes("not found") && lower.includes("token")) {
    return new ApiError(400, "Invalid Telegram bot token. Please check the token from @BotFather.");
  }
  if (status === 403 || lower.includes("blocked by the user") || lower.includes("user is deactivated")) {
    return new ApiError(403, "Message could not be delivered: the Telegram user has blocked this bot or deactivated their account.");
  }
  if (lower.includes("chat not found") || lower.includes("bot can't initiate conversation")) {
    return new ApiError(400, "Telegram user has not started a chat with this bot yet. They must press Start first.");
  }
  if (status === 429 || lower.includes("too many requests")) {
    return new ApiError(
      429,
      `Telegram Bot API rate limit reached.${retryAfter ? ` Please wait ${retryAfter} seconds.` : ""}`,
    );
  }
  return new ApiError(502, description || "Telegram Bot API request failed.");
}

async function callTelegramBotApi<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;
  let response: Response;

  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ApiError(502, "Unable to reach Telegram Bot API. Please try again.");
  }

  const payload = (await response.json().catch(() => null)) as {
    ok?: boolean;
    result?: T;
    description?: string;
    error_code?: number;
    parameters?: { retry_after?: number };
  } | null;

  if (!response.ok || !payload?.ok) {
    throw mapTelegramBotApiError(
      payload?.error_code || response.status,
      payload?.description || `Telegram API ${method} failed`,
      payload?.parameters?.retry_after,
    );
  }

  return payload.result as T;
}

export const telegramBotApi = {
  getMe(token: string) {
    return callTelegramBotApi<TelegramBotUser>(token, "getMe");
  },

  getWebhookInfo(token: string) {
    return callTelegramBotApi<TelegramWebhookInfo>(token, "getWebhookInfo");
  },

  setWebhook(
    token: string,
    params: {
      url: string;
      secret_token: string;
      allowed_updates?: string[];
      drop_pending_updates?: boolean;
    },
  ) {
    return callTelegramBotApi<boolean>(token, "setWebhook", {
      url: params.url,
      secret_token: params.secret_token,
      allowed_updates: params.allowed_updates || ["message", "edited_message"],
      drop_pending_updates: Boolean(params.drop_pending_updates),
    });
  },

  deleteWebhook(token: string, dropPendingUpdates = false) {
    return callTelegramBotApi<boolean>(token, "deleteWebhook", {
      drop_pending_updates: dropPendingUpdates,
    });
  },

  getFile(token: string, fileId: string) {
    return callTelegramBotApi<TelegramFileInfo>(token, "getFile", { file_id: fileId });
  },

  sendMessage(token: string, params: { chat_id: string | number; text: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendMessage", {
      chat_id: params.chat_id,
      text: params.text,
    });
  },

  sendPhoto(token: string, params: { chat_id: string | number; photo: string; caption?: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendPhoto", params);
  },

  sendDocument(token: string, params: { chat_id: string | number; document: string; caption?: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendDocument", params);
  },

  sendVideo(token: string, params: { chat_id: string | number; video: string; caption?: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendVideo", params);
  },

  sendAudio(token: string, params: { chat_id: string | number; audio: string; caption?: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendAudio", params);
  },

  sendVoice(token: string, params: { chat_id: string | number; voice: string; caption?: string }) {
    return callTelegramBotApi<TelegramSentMessage>(token, "sendVoice", params);
  },
};
