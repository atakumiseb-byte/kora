export interface InboundMessage {
  channel: string;
  peerId: string;
  text: string;
  contextToken: string;
  rawType: "text" | "voice" | "image" | "file";
  receivedAt: string;
}

export interface ChannelStatus {
  channel: string;
  connected: boolean;
  loginState: "idle" | "qr_ready" | "scanned" | "need_verifycode" | "confirmed" | "stale_token" | "error";
  qrUrl?: string;
  qrDataUrl?: string;
  accountHint?: string;
  lastError?: string;
  lastPeerHint?: string;
  lastInboundAt?: string;
}

export interface MessageChannel {
  readonly name: string;
  getStatus(): ChannelStatus;
  sendText(peerId: string, text: string, contextToken?: string): Promise<void>;
  sendFile(peerId: string, filePath: string, displayName?: string, contextToken?: string): Promise<void>;
}
