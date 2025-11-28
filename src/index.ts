import type {
  UIMessage,
  UIMessageChunk,
  ChatTransport,
  ChatRequestOptions,
} from "ai";

const DEFAULT_WS_URL = "wss://api.layercode.com/v1/agents/web/websocket";
const SDK_VERSION = "2.7.0";

// Layercode server message types
type LayercodeServerMessage =
  | { type: "turn.start"; role: "user" | "assistant"; turn_id?: string }
  | { type: "turn.end"; role: "user" | "assistant"; turn_id?: string }
  | { type: "response.text"; content: string; turn_id: string }
  | { type: "response.audio"; content: string; turn_id: string }
  | { type: "response.data"; data: unknown; turn_id: string }
  | { type: "user.transcript"; content: string; turn_id: string }
  | {
      type: "user.transcript.delta";
      content: string;
      turn_id: string;
      delta_counter?: number;
    }
  | {
      type: "user.transcript.interim_delta";
      content: string;
      turn_id: string;
      delta_counter?: number;
    };

// Layercode client message types
type LayercodeClientMessage =
  | { type: "client.ready" }
  | { type: "client.audio"; content: string }
  | { type: "client.response.text"; content: string }
  | { type: "client.response.data"; data: unknown };

export type LayercodeStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface LayercodeTransportOptions {
  agentId: string;
  authorizeSessionEndpoint: string;
  metadata?: Record<string, unknown>;
  conversationId?: string | null;
  onStatusChange?: (status: LayercodeStatus) => void;
  onConnect?: (info: { conversationId: string | null }) => void;
  onDisconnect?: () => void;
  onError?: (error: Error) => void;
}

interface AuthorizeSessionResponse {
  client_session_key: string;
  conversation_id: string;
}

const ACTIVE_STREAM_STORAGE_KEY = "layercode:active-stream";
const STREAM_STATE_TTL_MS = 1000 * 60 * 15; // 15 minutes

type SerializableChunk = UIMessageChunk;

interface StoredActiveStreamState {
  conversationId: string | null;
  turnId: string | null;
  completed: boolean;
  chunks: SerializableChunk[];
  timestamp: number;
}

const getSessionStorage = (): Storage | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

const readStoredActiveStream = (): StoredActiveStreamState | null => {
  const storage = getSessionStorage();
  if (!storage) return null;
  const raw = storage.getItem(ACTIVE_STREAM_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredActiveStreamState;
    if (Date.now() - parsed.timestamp > STREAM_STATE_TTL_MS) {
      storage.removeItem(ACTIVE_STREAM_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    storage.removeItem(ACTIVE_STREAM_STORAGE_KEY);
    return null;
  }
};

const writeStoredActiveStream = (value: StoredActiveStreamState | null) => {
  const storage = getSessionStorage();
  if (!storage) return;
  if (!value) {
    storage.removeItem(ACTIVE_STREAM_STORAGE_KEY);
    return;
  }
  storage.setItem(ACTIVE_STREAM_STORAGE_KEY, JSON.stringify(value));
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * ChatTransport for Layercode WebSocket communication.
 * Supports text messages and voice notes (audio blobs).
 */
export class LayercodeTransport implements ChatTransport<UIMessage> {
  private options: LayercodeTransportOptions;
  private ws: WebSocket | null = null;
  private conversationId: string | null = null;
  private status: LayercodeStatus = "disconnected";
  private activeStreamState: StoredActiveStreamState | null = null;

  private currentController: ReadableStreamDefaultController<UIMessageChunk> | null =
    null;
  private hasStartedMessage: boolean = false;
  private hasStartedText: boolean = false;
  private textPartId: string | null = null;
  private currentTurnId: string | null = null;
  private manualDisconnect = false;

  constructor(options: LayercodeTransportOptions) {
    this.options = options;
    this.conversationId = options.conversationId ?? null;
    this.restoreActiveStreamState();
  }

  private restoreActiveStreamState() {
    if (this.activeStreamState) return;
    const stored = readStoredActiveStream();
    if (!stored) return;
    this.activeStreamState = stored;
    if (!this.conversationId) {
      this.conversationId = stored.conversationId ?? null;
    }
    if (stored.turnId) {
      this.currentTurnId = stored.turnId;
    }
  }

  private getActiveStreamState(): StoredActiveStreamState | null {
    if (this.activeStreamState) {
      return this.activeStreamState;
    }
    this.restoreActiveStreamState();
    return this.activeStreamState;
  }

  private ensureActiveStream(turnId: string | null) {
    if (!turnId) return;
    const existing = this.getActiveStreamState();
    if (existing && !existing.completed && existing.turnId === turnId) {
      return;
    }
    this.activeStreamState = {
      conversationId: this.conversationId,
      turnId,
      completed: false,
      chunks: [],
      timestamp: Date.now(),
    };
    this.persistActiveStreamState();
  }

  private recordChunkForResume(chunk: UIMessageChunk) {
    const state = this.getActiveStreamState();
    if (!state || state.completed) return;
    state.chunks.push(chunk);
    this.persistActiveStreamState();
  }

  private persistActiveStreamState() {
    if (this.activeStreamState) {
      this.activeStreamState.timestamp = Date.now();
    }
    writeStoredActiveStream(this.activeStreamState);
  }

  private clearActiveStreamState() {
    this.activeStreamState = null;
    writeStoredActiveStream(null);
  }

  private markActiveStreamCompleted() {
    if (!this.activeStreamState) return;
    this.activeStreamState.completed = true;
    this.persistActiveStreamState();
    this.clearActiveStreamState();
  }

  private setStatus(status: LayercodeStatus) {
    this.status = status;
    this.options.onStatusChange?.(status);
  }

  private async authorizeSession(): Promise<AuthorizeSessionResponse> {
    const body = {
      agent_id: this.options.agentId,
      metadata: this.options.metadata ?? {},
      sdk_version: SDK_VERSION,
      ...(this.conversationId ? { conversation_id: this.conversationId } : {}),
    };

    const response = await fetch(this.options.authorizeSessionEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`Failed to authorize session: ${response.statusText}`);
    }

    return response.json();
  }

  private async ensureConnected(): Promise<void> {
    if (this.status === "connected" && this.ws?.readyState === WebSocket.OPEN) {
      return;
    }

    if (this.status === "connecting") {
      // Wait for existing connection attempt
      await new Promise<void>((resolve, reject) => {
        const check = setInterval(() => {
          if (this.status === "connected") {
            clearInterval(check);
            resolve();
          } else if (
            this.status === "error" ||
            this.status === "disconnected"
          ) {
            clearInterval(check);
            reject(new Error("Connection failed"));
          }
        }, 100);
      });
      return;
    }

    this.setStatus("connecting");

    const authResponse = await this.authorizeSession();
    this.conversationId = authResponse.conversation_id;

    const wsUrl = `${DEFAULT_WS_URL}?${new URLSearchParams({
      client_session_key: authResponse.client_session_key,
    })}`;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.setStatus("connected");
        this.options.onConnect?.({ conversationId: this.conversationId });
        this.wsSend({ type: "client.ready" });
        resolve();
      };

      ws.onmessage = (event) => this.handleMessage(event);

      ws.onclose = () => {
        const wasManual = this.manualDisconnect;
        this.manualDisconnect = false;
        this.setStatus("disconnected");
        this.options.onDisconnect?.();
        this.closeCurrentStream(wasManual ? "disconnect" : "abort");
        this.ws = null;
      };

      ws.onerror = () => {
        this.setStatus("error");
        const err = new Error("WebSocket connection error");
        this.options.onError?.(err);
        reject(err);
      };
    });
  }

  private handleMessage(event: MessageEvent) {
    try {
      const message: LayercodeServerMessage = JSON.parse(event.data);

      switch (message.type) {
        case "turn.start": {
          if (message.role === "assistant") {
            this.currentTurnId = message.turn_id ?? crypto.randomUUID();
            this.ensureActiveStream(this.currentTurnId);
            this.emitStart();
          }
          break;
        }

        case "response.text": {
          this.currentTurnId = message.turn_id;
          this.ensureActiveStream(this.currentTurnId);
          this.emitStart();
          this.emitTextDelta(message.content);
          break;
        }

        case "turn.end": {
          if (message.role === "assistant") {
            this.closeCurrentStream();
          }
          break;
        }

        case "response.data": {
          this.enqueueStreamChunk({
            type: "data-layercode" as `data-${string}`,
            data: message.data,
            id: crypto.randomUUID(),
          } as UIMessageChunk);
          break;
        }
      }
    } catch (error) {
      console.error("Error processing message:", error);
    }
  }

  private enqueueStreamChunk(chunk: UIMessageChunk) {
    if (this.currentController) {
      this.currentController.enqueue(chunk);
    }
    this.recordChunkForResume(chunk);
  }

  private syncResumableFlagsFromChunk(chunk: UIMessageChunk) {
    switch (chunk.type) {
      case "start":
        this.hasStartedMessage = true;
        if ("messageId" in chunk && chunk.messageId) {
          this.currentTurnId = chunk.messageId;
        }
        break;
      case "text-start":
        this.hasStartedText = true;
        if ("id" in chunk) {
          this.textPartId = chunk.id;
        }
        break;
      case "text-delta":
        if (!this.textPartId && "id" in chunk) {
          this.textPartId = chunk.id;
        }
        break;
      case "text-end":
        this.hasStartedText = false;
        break;
      case "finish":
        this.hasStartedMessage = false;
        break;
    }
  }

  private emitStart() {
    if (!this.currentController || this.hasStartedMessage) return;
    this.hasStartedMessage = true;
    this.enqueueStreamChunk({
      type: "start",
      messageId: this.currentTurnId,
    } as UIMessageChunk);
  }

  private emitTextDelta(content: string) {
    if (!this.currentController) return;

    if (!this.hasStartedText) {
      this.hasStartedText = true;
      this.textPartId = crypto.randomUUID();
      this.enqueueStreamChunk({
        type: "text-start",
        id: this.textPartId,
      } as UIMessageChunk);
    }

    this.enqueueStreamChunk({
      type: "text-delta",
      id: this.textPartId!,
      delta: content,
    } as UIMessageChunk);
  }

  private closeCurrentStream(
    reason: "complete" | "abort" | "disconnect" = "complete"
  ) {
    const controller = this.currentController;
    const shouldFinalize = reason === "complete" || reason === "disconnect";

    if (shouldFinalize && this.hasStartedText && this.textPartId) {
      this.enqueueStreamChunk({
        type: "text-end",
        id: this.textPartId,
      } as UIMessageChunk);
    }

    if (shouldFinalize && this.hasStartedMessage) {
      this.enqueueStreamChunk({
        type: "finish",
        finishReason: "stop",
      } as UIMessageChunk);
    }

    if (reason === "abort" && controller) {
      controller.enqueue({
        type: "error",
        errorText: "Connection lost. Attempting to resume...",
      } as UIMessageChunk);
    }

    try {
      controller?.close();
    } catch {
      // Already closed
    }

    this.currentController = null;
    this.hasStartedMessage = false;
    this.hasStartedText = false;
    this.textPartId = null;

    if (shouldFinalize) {
      this.markActiveStreamCompleted();
    } else {
      this.persistActiveStreamState();
    }
  }

  private wsSend(message: LayercodeClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  /**
   * Send messages to Layercode. Supports text and audio file parts.
   */
  async sendMessages(
    options: {
      trigger: "submit-message" | "regenerate-message";
      chatId: string;
      messageId: string | undefined;
      messages: UIMessage[];
      abortSignal: AbortSignal | undefined;
    } & ChatRequestOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    const { messages, abortSignal } = options;

    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== "user") {
      return new ReadableStream({ start: (c) => c.close() });
    }

    return new ReadableStream({
      start: async (controller) => {
        this.currentController = controller;
        this.hasStartedMessage = false;
        this.hasStartedText = false;
        this.textPartId = null;

        try {
          await this.ensureConnected();

          if (abortSignal) {
            abortSignal.addEventListener("abort", () => {
              controller.enqueue({ type: "abort" });
              this.currentController = null;
              try {
                controller.close();
              } catch {}
            });
          }

          // Process message parts
          for (const part of lastMessage.parts) {
            if (part.type === "text" && part.text) {
              this.wsSend({ type: "client.response.text", content: part.text });
            } else if (part.type === "file") {
              // Handle audio file (voice note)
              await this.sendAudioFile(part);
            }
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          this.options.onError?.(err);
          controller.enqueue({
            type: "error",
            errorText: err.message,
          } as UIMessageChunk);
          controller.close();
          this.currentController = null;
        }
      },
    });
  }

  /**
   * Send an audio file as base64 audio chunks to Layercode.
   */
  private async sendAudioFile(filePart: {
    type: "file";
    url: string;
    mediaType: string;
  }): Promise<void> {
    try {
      // Fetch the audio file from the data URL or blob URL
      const response = await fetch(filePart.url);
      const blob = await response.blob();

      // Convert to ArrayBuffer
      const arrayBuffer = await blob.arrayBuffer();

      // For now, send as a single audio chunk
      // In production, you might want to chunk this
      const base64 = arrayBufferToBase64(arrayBuffer);
      this.wsSend({ type: "client.audio", content: base64 });
    } catch (error) {
      console.error("Error sending audio file:", error);
      throw error;
    }
  }

  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    const state = this.getActiveStreamState();
    if (!state || state.completed) {
      if (state?.completed) {
        this.clearActiveStreamState();
      }
      return null;
    }

    return new ReadableStream({
      start: async (controller) => {
        this.currentController = controller;
        this.hasStartedMessage = false;
        this.hasStartedText = false;
        this.textPartId = null;
        this.currentTurnId = state.turnId;

        for (const chunk of state.chunks) {
          controller.enqueue(chunk);
          this.syncResumableFlagsFromChunk(chunk);
        }

        try {
          await this.ensureConnected();
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          controller.enqueue({
            type: "error",
            errorText: err.message,
          } as UIMessageChunk);
          controller.close();
          this.currentController = null;
          this.options.onError?.(err);
        }
      },
    });
  }

  disconnect(): void {
    this.manualDisconnect = true;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.closeCurrentStream("disconnect");
    this.setStatus("disconnected");
    this.manualDisconnect = false;
  }

  getConversationId(): string | null {
    return this.conversationId;
  }

  getStatus(): LayercodeStatus {
    return this.status;
  }
}
