import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import QRCode from "qrcode";
import { DATA_DIR, maskSecret, writeFileAtomic } from "../config.ts";
import type { ChannelStatus, InboundMessage, MessageChannel } from "./types.ts";

const DEFAULT_LOGIN_BASE = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "2.4.6";
const ILINK_APP_ID = "bot";
const ILINK_CLIENT_VERSION = "132102"; // (2 << 16) | (4 << 8) | 6
const BOT_AGENT = "Kora/0.1.0 (nodejs)";
const TYPING_TICKET_TTL_MS = 30 * 60 * 1000;

interface PersistedWeixinState {
  botToken?: string;
  botId?: string;
  userId?: string;
  baseUrl?: string;
  updatesBuf?: string;
  contextTokens: Record<string, string>;
  lastPeerId?: string;
  lastInboundAt?: string;
  knownTokens: string[];
}

interface ILinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
  file_item?: { file_name?: string };
  image_item?: Record<string, unknown>;
}

interface ILinkInboundMsg {
  from_user_id?: string;
  to_user_id?: string;
  group_id?: string;
  message_type?: number;
  context_token?: string;
  item_list?: ILinkMessageItem[];
}

interface ILinkApiResult {
  ret?: number;
  errcode?: number;
  errmsg?: string;
}

export function isTrustedWeixinBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "weixin.qq.com" || host.endsWith(".weixin.qq.com") || host.endsWith(".qq.com");
  } catch {
    return false;
  }
}

export function getILinkErrorCode(resp: ILinkApiResult): number {
  if (typeof resp.errcode === "number" && resp.errcode !== 0) return resp.errcode;
  if (typeof resp.ret === "number" && resp.ret !== 0) return resp.ret;
  return 0;
}

export class WeixinILinkChannel implements MessageChannel {
  readonly name = "weixin-ilink";
  private readonly statePath: string;
  private state: PersistedWeixinState;
  private typingTickets = new Map<string, { ticket: string; fetchedAt: number }>();
  private peerQueues = new Map<string, Promise<void>>();
  private status: ChannelStatus;
  private abortController: AbortController | null = null;
  private pollingPromise: Promise<void> | null = null;
  private pendingVerifyCode: string | null = null;
  private onMessageCb: ((msg: InboundMessage) => Promise<void>) | null = null;

  constructor(statePath = join(DATA_DIR, "weixin-state.json")) {
    this.statePath = statePath;
    this.state = this.loadState();
    this.status = this.buildInitialStatus();
  }

  private buildInitialStatus(): ChannelStatus {
    return {
      channel: this.name,
      connected: false,
      loginState: this.state.botToken ? "confirmed" : "idle",
      accountHint: this.state.botId ? maskSecret(this.state.botId) : undefined,
      lastPeerHint: this.state.lastPeerId ? maskSecret(this.state.lastPeerId) : undefined,
      lastInboundAt: this.state.lastInboundAt,
    };
  }

  resetState(): void {
    this.state = { contextTokens: {}, knownTokens: [] };
    this.typingTickets.clear();
    this.peerQueues.clear();
    this.pendingVerifyCode = null;
    this.status = this.buildInitialStatus();
  }

  onMessage(cb: (msg: InboundMessage) => Promise<void>): void {
    this.onMessageCb = cb;
  }

  getStatus(): ChannelStatus {
    return { ...this.status };
  }

  hasCredentials(): boolean {
    return Boolean(this.state.botToken);
  }

  getLastPeerId(): string | undefined {
    return this.state.lastPeerId;
  }

  submitVerifyCode(code: string): void {
    this.pendingVerifyCode = code.trim();
  }

  private setStatus(patch: Partial<ChannelStatus>): void {
    this.status = { ...this.status, ...patch };
  }

  private loadState(): PersistedWeixinState {
    if (!existsSync(this.statePath)) {
      return { contextTokens: {}, knownTokens: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf-8")) as Partial<PersistedWeixinState>;
      return {
        botToken: parsed.botToken,
        botId: parsed.botId,
        userId: parsed.userId,
        baseUrl: parsed.baseUrl && isTrustedWeixinBaseUrl(parsed.baseUrl) ? parsed.baseUrl : undefined,
        updatesBuf: parsed.updatesBuf,
        contextTokens: parsed.contextTokens ?? {},
        lastPeerId: parsed.lastPeerId,
        lastInboundAt: parsed.lastInboundAt,
        knownTokens: Array.isArray(parsed.knownTokens) ? parsed.knownTokens.slice(-3) : [],
      };
    } catch {
      return { contextTokens: {}, knownTokens: [] };
    }
  }

  private saveState(): void {
    writeFileAtomic(this.statePath, JSON.stringify(this.state, null, 2), 0o600);
  }

  private baseUrl(): string {
    const candidate = this.state.baseUrl && isTrustedWeixinBaseUrl(this.state.baseUrl) ? this.state.baseUrl : DEFAULT_LOGIN_BASE;
    return candidate.replace(/\/+$/, "");
  }

  private baseInfo() {
    return {
      channel_version: CHANNEL_VERSION,
      bot_agent: BOT_AGENT,
    };
  }

  private buildHeaders(method: "GET" | "POST", includeAuth: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
    };
    if (method === "POST") {
      const randomUin = randomBytes(4).readUInt32BE(0);
      headers["Content-Type"] = "application/json";
      headers.AuthorizationType = "ilink_bot_token";
      headers["X-WECHAT-UIN"] = Buffer.from(String(randomUin), "utf-8").toString("base64");
      if (includeAuth && this.state.botToken) {
        headers.Authorization = `Bearer ${this.state.botToken}`;
      }
    }
    return headers;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    url: string,
    body: unknown,
    includeAuth: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const resp = await fetch(url, {
        method,
        headers: this.buildHeaders(method, includeAuth),
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} on ${new URL(url).pathname}: ${text.slice(0, 200)}`);
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`Invalid JSON on ${new URL(url).pathname}: ${text.slice(0, 160)}`);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  private assertApiOk(resp: ILinkApiResult, op: string): void {
    const code = getILinkErrorCode(resp);
    if (code === -14) {
      this.setStatus({
        connected: false,
        loginState: "stale_token",
        lastError: "微信登录凭证已过期（-14），请在控制台重新扫码绑定。",
      });
      throw new Error(`WeChat ${op} failed: stale token (-14)`);
    }
    if (code !== 0) {
      throw new Error(`WeChat ${op} failed: code=${code} ${resp.errmsg ?? ""}`);
    }
  }

  /**
   * Runs the official iLink 2.4.6 QR login state machine.
   * Renders a browser Data URL and terminal ASCII QR without leaving QR images on disk.
   */
  async loginWithQr(signal?: AbortSignal): Promise<{ botId: string }> {
    let refreshes = 0;
    const maxRefreshes = 3;
    const deadline = Date.now() + 480_000;

    while (!signal?.aborted && Date.now() < deadline) {
      let qrResp: { qrcode?: string; qrcode_img_content?: string; ret?: number; errmsg?: string };
      try {
        qrResp = await this.requestJson(
          "POST",
          `${DEFAULT_LOGIN_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`,
          { local_token_list: this.state.knownTokens.slice(-3) },
          false,
          15_000,
          signal,
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        // Fallback to 1.x GET endpoint if needed
        qrResp = await this.requestJson(
          "GET",
          `${DEFAULT_LOGIN_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`,
          undefined,
          false,
          15_000,
          signal,
        );
      }

      if (!qrResp.qrcode || !qrResp.qrcode_img_content) {
        throw new Error(`Failed to fetch WeChat QR code: ${JSON.stringify(qrResp)}`);
      }

      const qrCodeId = qrResp.qrcode;
      const qrUrl = qrResp.qrcode_img_content;
      const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 320, margin: 2 });
      try {
        const ascii = await QRCode.toString(qrUrl, { type: "terminal", small: true });
        console.log("\n请使用手机微信扫一扫下方二维码（或直接打开浏览器控制台扫码）：\n" + ascii);
      } catch {
        // non-fatal if terminal cannot render
      }

      this.setStatus({
        loginState: "qr_ready",
        qrUrl,
        qrDataUrl,
        lastError: undefined,
      });

      let pollBase = DEFAULT_LOGIN_BASE;
      this.pendingVerifyCode = null;

      while (!signal?.aborted && Date.now() < deadline) {
        let statusUrl = `${pollBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrCodeId)}`;
        if (this.pendingVerifyCode) {
          statusUrl += `&verify_code=${encodeURIComponent(this.pendingVerifyCode)}`;
          this.pendingVerifyCode = null;
        }

        let st: {
          status?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          ilink_user_id?: string;
          baseurl?: string;
          redirect_host?: string;
        };

        try {
          st = await this.requestJson("GET", statusUrl, undefined, false, 36_000, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          await sleep(1000, signal);
          continue;
        }

        if (st.status === "wait") {
          continue;
        }
        if (st.status === "scaned") {
          this.setStatus({ loginState: "scanned" });
          continue;
        }
        if (st.status === "need_verifycode") {
          this.setStatus({ loginState: "need_verifycode" });
          while (!this.pendingVerifyCode && !signal?.aborted && Date.now() < deadline) {
            await sleep(500, signal);
          }
          continue;
        }
        if (st.status === "scaned_but_redirect" && st.redirect_host) {
          const candidate = `https://${st.redirect_host.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
          if (isTrustedWeixinBaseUrl(candidate)) {
            pollBase = candidate;
          }
          continue;
        }
        if (st.status === "binded_redirect") {
          if (this.state.botToken && this.state.botId) {
            this.setStatus({
              loginState: "confirmed",
              accountHint: maskSecret(this.state.botId),
              qrUrl: undefined,
              qrDataUrl: undefined,
            });
            return { botId: this.state.botId };
          }
          refreshes += 1;
          if (refreshes > maxRefreshes) {
            throw new Error(`WeChat QR login stopped after ${maxRefreshes} refreshes (binded_redirect without local token)`);
          }
          break;
        }
        if (st.status === "confirmed") {
          if (!st.bot_token || !st.ilink_bot_id) {
            throw new Error("WeChat confirmed login but did not return bot_token/ilink_bot_id");
          }
          const isNewAccount = Boolean(this.state.botId && this.state.botId !== st.ilink_bot_id);
          this.state.botToken = st.bot_token;
          this.state.botId = st.ilink_bot_id;
          this.state.userId = st.ilink_user_id;
          this.state.baseUrl = st.baseurl && isTrustedWeixinBaseUrl(st.baseurl) ? st.baseurl : DEFAULT_LOGIN_BASE;
          if (isNewAccount) {
            this.state.updatesBuf = "";
            this.state.contextTokens = {};
            this.state.lastPeerId = undefined;
          }
          this.state.knownTokens = [...new Set([...this.state.knownTokens, st.bot_token])].slice(-3);
          this.typingTickets.clear();
          this.saveState();
          this.setStatus({
            loginState: "confirmed",
            accountHint: maskSecret(st.ilink_bot_id),
            qrUrl: undefined,
            qrDataUrl: undefined,
            lastError: undefined,
          });
          return { botId: st.ilink_bot_id };
        }
        if (st.status === "expired" || st.status === "verify_code_blocked") {
          refreshes += 1;
          if (refreshes > maxRefreshes) {
            throw new Error(`WeChat QR login stopped after ${maxRefreshes} refreshes (${st.status})`);
          }
          break;
        }
        await sleep(1000, signal);
      }
    }
    throw new Error("WeChat QR login timed out or was cancelled.");
  }

  async startPolling(): Promise<void> {
    if (!this.state.botToken) {
      throw new Error("Cannot start WeChat polling before QR login.");
    }
    if (this.abortController) return;
    const controller = new AbortController();
    this.abortController = controller;
    const signal = controller.signal;

    const runLoop = async (): Promise<void> => {
      try {
        await this.requestJson(
          "POST",
          `${this.baseUrl()}/ilink/bot/msg/notifystart`,
          { base_info: this.baseInfo() },
          true,
          10_000,
          signal,
        );
      } catch {
        // non-fatal per 2.4.6 spec
      }

      if (signal.aborted) return;
      this.setStatus({ connected: true, loginState: "confirmed", lastError: undefined });

      let consecutiveErrors = 0;
      let pollTimeoutMs = 36_000;

      try {
        while (!signal.aborted) {
          try {
            const resp = await this.requestJson<
              ILinkApiResult & {
                msgs?: ILinkInboundMsg[];
                get_updates_buf?: string;
                longpolling_timeout_ms?: number;
              }
            >(
              "POST",
              `${this.baseUrl()}/ilink/bot/getupdates`,
              {
                get_updates_buf: this.state.updatesBuf ?? "",
                base_info: this.baseInfo(),
              },
              true,
              pollTimeoutMs,
              signal,
            );

            const code = getILinkErrorCode(resp);
            if (code === -14) {
              this.setStatus({
                connected: false,
                loginState: "stale_token",
                lastError: "微信登录凭证已过期（-14），请在控制台重新扫码绑定。",
              });
              break;
            }
            if (code !== 0) {
              throw new Error(`getupdates business error ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg ?? ""}`);
            }

            consecutiveErrors = 0;
            if (typeof resp.longpolling_timeout_ms === "number" && resp.longpolling_timeout_ms > 5_000) {
              pollTimeoutMs = Math.min(resp.longpolling_timeout_ms + 5_000, 120_000);
            }
            if (resp.get_updates_buf) {
              this.state.updatesBuf = resp.get_updates_buf;
              this.saveState();
            }

            for (const msg of resp.msgs ?? []) {
              // Strict 1v1 owner boundary: ignore group messages, self-echoes, and non-owner senders
              if (msg.group_id) continue;
              if (msg.message_type === 2) continue;
              const peerId = msg.from_user_id;
              if (!peerId) continue;
              if (this.state.userId && peerId !== this.state.userId) continue;

              const parsed = extractInboundContent(msg);
              if (!parsed) continue;

              if (msg.context_token) {
                this.state.contextTokens[peerId] = msg.context_token;
              }
              this.state.lastPeerId = peerId;
              this.state.lastInboundAt = new Date().toISOString();
              this.saveState();
              this.setStatus({ lastPeerHint: maskSecret(peerId), lastInboundAt: this.state.lastInboundAt });

              const inbound: InboundMessage = {
                channel: this.name,
                peerId,
                text: parsed.text,
                contextToken: msg.context_token ?? this.state.contextTokens[peerId] ?? "",
                rawType: parsed.rawType,
                receivedAt: this.state.lastInboundAt,
              };

              if (this.onMessageCb) {
                this.enqueueInbound(inbound);
              }
            }
          } catch (err) {
            if (signal.aborted) break;
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof Error && err.name === "AbortError") {
              continue;
            }
            consecutiveErrors += 1;
            this.setStatus({ lastError: msg });
            const backoff = consecutiveErrors >= 3 ? 30_000 : 2_000;
            if (consecutiveErrors >= 3) consecutiveErrors = 0;
            await sleep(backoff, signal);
          }
        }
      } finally {
        if (this.abortController?.signal === signal) {
          this.abortController = null;
          this.setStatus({ connected: false });
        }
      }
    };

    const p = runLoop();
    this.pollingPromise = p;
    await p;
    if (this.pollingPromise === p) {
      this.pollingPromise = null;
    }
  }

  private enqueueInbound(inbound: InboundMessage): void {
    const prev = this.peerQueues.get(inbound.peerId) ?? Promise.resolve();
    const next = prev
      .then(() => this.handleMessageWithTyping(inbound))
      .catch((err) => {
        console.error("[Kora] Inbound handler error:", err instanceof Error ? err.message : String(err));
      });
    this.peerQueues.set(inbound.peerId, next);
  }

  private async handleMessageWithTyping(inbound: InboundMessage): Promise<void> {
    const ticket = await this.ensureTypingTicket(inbound.peerId, inbound.contextToken);
    if (ticket) {
      await this.sendTyping(inbound.peerId, ticket, 1).catch(() => {});
    }
    try {
      await this.onMessageCb?.(inbound);
    } finally {
      if (ticket) {
        await this.sendTyping(inbound.peerId, ticket, 2).catch(() => {});
      }
    }
  }

  async stopPolling(): Promise<void> {
    const controller = this.abortController;
    const pending = this.pollingPromise;
    if (!controller && !pending) return;
    controller?.abort();
    this.abortController = null;
    this.setStatus({ connected: false });
    if (pending) {
      await pending.catch(() => {});
    }
    if (this.state.botToken) {
      await this.requestJson(
        "POST",
        `${this.baseUrl()}/ilink/bot/msg/notifystop`,
        { base_info: this.baseInfo() },
        true,
        5_000,
      ).catch(() => {});
    }
  }

  private async ensureTypingTicket(peerId: string, contextToken?: string): Promise<string | null> {
    const cached = this.typingTickets.get(peerId);
    if (cached && Date.now() - cached.fetchedAt < TYPING_TICKET_TTL_MS) {
      return cached.ticket;
    }
    try {
      const resp = await this.requestJson<ILinkApiResult & { typing_ticket?: string }>(
        "POST",
        `${this.baseUrl()}/ilink/bot/getconfig`,
        {
          ilink_user_id: peerId,
          ...(contextToken ? { context_token: contextToken } : {}),
          base_info: this.baseInfo(),
        },
        true,
        10_000,
      );
      if (resp.typing_ticket) {
        this.typingTickets.set(peerId, { ticket: resp.typing_ticket, fetchedAt: Date.now() });
        return resp.typing_ticket;
      }
    } catch {
      // non-fatal
    }
    return null;
  }

  private async sendTyping(peerId: string, ticket: string, status: 1 | 2): Promise<void> {
    await this.requestJson(
      "POST",
      `${this.baseUrl()}/ilink/bot/sendtyping`,
      {
        ilink_user_id: peerId,
        typing_ticket: ticket,
        status,
        base_info: this.baseInfo(),
      },
      true,
      10_000,
    );
  }

  private resolveContextToken(peerId: string, explicit?: string): string {
    const token = explicit || this.state.contextTokens[peerId];
    if (!token) {
      throw new Error("No active WeChat context_token for this user yet. Send one message in WeChat first.");
    }
    return token;
  }

  async sendText(peerId: string, text: string, contextToken?: string): Promise<void> {
    const token = this.resolveContextToken(peerId, contextToken);
    const chunks = splitWechatText(text, 1800);
    for (const chunk of chunks) {
      const resp = await this.requestJson<ILinkApiResult>(
        "POST",
        `${this.baseUrl()}/ilink/bot/sendmessage`,
        {
          msg: {
            from_user_id: "",
            to_user_id: peerId,
            client_id: `kora-${randomUUID()}`,
            message_type: 2,
            message_state: 2,
            context_token: token,
            item_list: [{ type: 1, text_item: { text: chunk } }],
          },
          base_info: this.baseInfo(),
        },
        true,
        15_000,
      );
      this.assertApiOk(resp, "sendmessage");
    }
  }

  private async uploadEncryptedFile(
    peerId: string,
    filePath: string,
  ): Promise<{ encryptedParam: string; aesKeyBase64: string; rawSize: number }> {
    const rawBuf = readFileSync(filePath);
    const rawSize = rawBuf.length;
    const rawMd5 = createHash("md5").update(rawBuf).digest("hex");
    const aesKeyBytes = randomBytes(16);
    const aesKeyHex = aesKeyBytes.toString("hex");
    const fileKey = randomBytes(16).toString("hex");

    const cipher = createCipheriv("aes-128-ecb", aesKeyBytes, null);
    const encrypted = Buffer.concat([cipher.update(rawBuf), cipher.final()]);
    const cipherSize = encrypted.length;

    const upMeta = await this.requestJson<
      ILinkApiResult & {
        upload_param?: string;
        upload_full_url?: string;
      }
    >(
      "POST",
      `${this.baseUrl()}/ilink/bot/getuploadurl`,
      {
        filekey: fileKey,
        media_type: 3,
        to_user_id: peerId,
        rawsize: rawSize,
        rawfilemd5: rawMd5,
        filesize: cipherSize,
        no_need_thumb: true,
        aeskey: aesKeyHex,
        base_info: this.baseInfo(),
      },
      true,
      15_000,
    );
    this.assertApiOk(upMeta, "getuploadurl");

    const uploadUrl =
      upMeta.upload_full_url ||
      (upMeta.upload_param
        ? `${DEFAULT_CDN_BASE}/upload?encrypted_query_param=${encodeURIComponent(upMeta.upload_param)}&filekey=${encodeURIComponent(fileKey)}`
        : "");
    if (!uploadUrl) {
      throw new Error("getuploadurl returned neither upload_full_url nor upload_param");
    }

    const uploadController = new AbortController();
    const uploadTimer = setTimeout(() => uploadController.abort(), 60_000);
    let cdnResp: Response;
    try {
      cdnResp = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: encrypted,
        signal: uploadController.signal,
      });
    } finally {
      clearTimeout(uploadTimer);
    }
    if (!cdnResp.ok) {
      throw new Error(`WeChat CDN upload failed with HTTP ${cdnResp.status}`);
    }
    const encryptedParam = cdnResp.headers.get("x-encrypted-param") ?? "";
    if (!encryptedParam) {
      throw new Error("WeChat CDN upload succeeded but omitted x-encrypted-param header");
    }

    return {
      encryptedParam,
      aesKeyBase64: Buffer.from(aesKeyHex, "utf-8").toString("base64"),
      rawSize,
    };
  }

  async sendFile(peerId: string, filePath: string, displayName?: string, contextToken?: string): Promise<void> {
    const token = this.resolveContextToken(peerId, contextToken);
    const uploaded = await this.uploadEncryptedFile(peerId, filePath);
    const fileName = displayName || basename(filePath);

    const resp = await this.requestJson<ILinkApiResult>(
      "POST",
      `${this.baseUrl()}/ilink/bot/sendmessage`,
      {
        msg: {
          from_user_id: "",
          to_user_id: peerId,
          client_id: `kora-file-${randomUUID()}`,
          message_type: 2,
          message_state: 2,
          context_token: token,
          item_list: [
            {
              type: 4,
              file_item: {
                media: {
                  encrypt_query_param: uploaded.encryptedParam,
                  aes_key: uploaded.aesKeyBase64,
                  encrypt_type: 1,
                },
                file_name: fileName,
                len: String(uploaded.rawSize),
              },
            },
          ],
        },
        base_info: this.baseInfo(),
      },
      true,
      15_000,
    );
    this.assertApiOk(resp, "sendFile");
  }
}

export function extractInboundContent(
  msg: ILinkInboundMsg,
): { text: string; rawType: InboundMessage["rawType"] } | null {
  for (const item of msg.item_list ?? []) {
    if (item.type === 1 && item.text_item?.text?.trim()) {
      return { text: item.text_item.text.trim(), rawType: "text" };
    }
    if (item.voice_item?.text?.trim()) {
      return { text: item.voice_item.text.trim(), rawType: "voice" };
    }
    if (item.type === 4 && item.file_item?.file_name) {
      return { text: `[收到文件] ${item.file_item.file_name}`, rawType: "file" };
    }
    if (item.type === 2 && item.image_item) {
      return { text: "[收到图片]", rawType: "image" };
    }
  }
  return null;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function splitWechatText(text: string, maxLen = 1800): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf("\n", maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    // Never bisect a UTF-16 surrogate pair (e.g. Emoji)
    if (cut > 0 && isHighSurrogate(rest.charCodeAt(cut - 1))) {
      cut -= 1;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const t = setTimeout(resolvePromise, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolvePromise();
      },
      { once: true },
    );
  });
}
