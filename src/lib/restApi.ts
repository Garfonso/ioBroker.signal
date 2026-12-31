/** Backend for signal-cli-rest-api, see https://github.com/bbernhard/signal-cli-rest-api */
import WebSocket from 'ws';

import { parseEnvelope } from './envelope';
import { errorText, SignalError } from './errors';
import { normalizeId } from './recipients';
import type {
    BackendEvents,
    BackendHost,
    BackendInfo,
    BackendProblem,
    OutgoingFile,
    OutgoingMessage,
    SignalAccount,
    SignalBackend,
    SignalContact,
    SignalGroup,
} from './types';

export interface RestApiOptions {
    /** Base URL of the server, e.g. `http://192.168.1.10:8080` */
    url: string;
    /** Phone number or UUID; empty = the only account of the server */
    account: string;
    /** Seconds between two requests for new messages, if the server is not in the json-rpc mode */
    pollInterval: number;
    /** Shorter times for the tests */
    timing?: Partial<Timing>;
}

interface Timing {
    requestTimeout: number;
    reconnectMin: number;
    reconnectMax: number;
    heartbeat: number;
}

const DEFAULT_TIMING: Timing = {
    // sending in the normal mode starts a JVM for every message
    requestTimeout: 60_000,
    reconnectMin: 5_000,
    reconnectMax: 60_000,
    heartbeat: 60_000,
};

const NO_ACCOUNT: SignalAccount = { number: '', uuid: '' };

/** Characters that would end the file name inside of a data URL. */
const FORBIDDEN_IN_FILE_NAME = /[;,"\\/\r\n]/g;

/**
 * Checks and normalizes the URL of the settings.
 *
 * @param url the input of the user
 */
export function normalizeUrl(url: string): string {
    const trimmed = (url || '').trim();
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    let parsed: URL;
    try {
        parsed = new URL(withScheme);
    } catch {
        throw new SignalError('BAD_REQUEST', `"${trimmed}" is not a valid URL of a signal-cli-rest-api server`);
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

function toDataUrl(file: OutgoingFile): string {
    const name = file.fileName?.replace(FORBIDDEN_IN_FILE_NAME, '_');
    return `data:${file.contentType};${name ? `filename=${name};` : ''}base64,${file.data}`;
}

/**
 * The URL of the container that the adapter runs itself.
 *
 * @param bind the address the port is published on
 * @param port the port of the host
 */
export function dockerServerUrl(bind: string, port: number): string {
    const host = !bind || bind === '0.0.0.0' ? '127.0.0.1' : bind;
    return `http://${host}:${Number(port) || 8080}`;
}

export class RestApiBackend implements SignalBackend {
    public account: SignalAccount = NO_ACCOUNT;
    public info: BackendInfo | null = null;
    public connected = false;

    private readonly url: string;
    private readonly timing: Timing;
    private events: BackendEvents | null = null;
    private readonly abort = new AbortController();
    private socket: WebSocket | null = null;
    private timer: ioBroker.Timeout | undefined;
    private heartbeatTimer: ioBroker.Timeout | undefined;
    private failures = 0;

    /**
     * @param host the functions of the adapter
     * @param options the settings
     */
    public constructor(
        private readonly host: BackendHost,
        private readonly options: RestApiOptions,
    ) {
        this.url = normalizeUrl(options.url);
        this.timing = { ...DEFAULT_TIMING, ...options.timing };
    }

    public start(events: BackendEvents): void {
        this.events = events;
        void this.connect();
    }

    public stop(): void {
        this.events = null;
        this.connected = false;
        this.host.stopTimer(this.timer);
        this.host.stopTimer(this.heartbeatTimer);
        this.abort.abort();
        this.socket?.removeAllListeners();
        // terminating a socket that is still connecting emits an error
        this.socket?.on('error', () => {});
        this.socket?.terminate();
        this.socket = null;
    }

    // ---- requests -------------------------------------------------------------------------------------------

    private async request(method: string, path: string, body?: unknown): Promise<Response> {
        let response: Response;
        try {
            response = await fetch(`${this.url}${path}`, {
                method,
                signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.timing.requestTimeout)]),
                ...(body === undefined
                    ? {}
                    : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
            });
        } catch (error) {
            const cause = (
                error as {
                    cause?: unknown;
                }
            ).cause;
            throw new SignalError(
                'NOT_CONNECTED',
                `Cannot reach signal-cli-rest-api at ${this.url}: ${errorText(cause || error)}`,
            );
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            let message = text;
            try {
                message =
                    (
                        JSON.parse(text) as {
                            error?: string;
                        }
                    ).error || text;
            } catch {
                // the answer of a proxy
            }
            throw new SignalError(
                response.status === 404 ? 'NOT_SUPPORTED' : 'SEND_FAILED',
                `signal-cli-rest-api answered ${response.status}: ${message.trim().slice(0, 500)}`,
            );
        }
        return response;
    }

    private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await this.request(method, path, body);
        return (await response.json()) as T;
    }

    /** The own account for the path of a request. */
    private get accountId(): string {
        const id = this.account.number || this.account.uuid;
        if (!id) {
            throw new SignalError('NOT_CONNECTED', 'No Signal account: link or select one in the settings');
        }
        return id;
    }

    private get accountPath(): string {
        return encodeURIComponent(this.accountId);
    }

    public async getInfo(): Promise<BackendInfo> {
        const about = await this.json<{
            version?: string;
            mode?: string;
        }>('GET', '/v1/about');
        if (typeof about?.mode !== 'string') {
            throw new SignalError('NOT_CONNECTED', `The server at ${this.url} is not a signal-cli-rest-api`);
        }
        return { version: about.version || 'unknown', mode: about.mode };
    }

    public async getAccounts(): Promise<SignalAccount[]> {
        // up to 0.101 a list of numbers
        const accounts = await this.json<
            (
                | string
                | {
                      number?: string;
                      aci?: string;
                  }
            )[]
        >('GET', '/v1/accounts');
        return (accounts ?? []).map(a =>
            typeof a === 'string' ? { number: a, uuid: '' } : { number: a.number || '', uuid: a.aci || '' },
        );
    }

    public async getContacts(): Promise<SignalContact[]> {
        const contacts = await this.json<
            {
                name?: string;
                given_name?: string;
                profile_name?: string;
                number?: string;
                uuid?: string;
                username?: string;
                nickname?: {
                    name?: string;
                };
            }[]
        >('GET', `/v1/contacts/${this.accountPath}`);
        return (contacts ?? []).map(c => ({
            name: c.nickname?.name || c.name || c.profile_name || c.given_name || '',
            ...(c.number ? { number: c.number } : {}),
            ...(c.uuid ? { uuid: c.uuid } : {}),
            ...(c.username ? { username: c.username } : {}),
        }));
    }

    public async getGroups(): Promise<SignalGroup[]> {
        const groups = await this.json<
            {
                id: string;
                name?: string;
                members?: string[];
                member?: boolean;
            }[]
        >('GET', `/v1/groups/${this.accountPath}`);
        return (groups ?? [])
            .filter(g => g.member !== false)
            .map(g => ({ id: g.id, name: g.name || '', members: g.members?.length ?? 0 }));
    }

    public async getLinkQrCode(deviceName: string): Promise<Buffer> {
        const response = await this.request('GET', `/v1/qrcodelink?device_name=${encodeURIComponent(deviceName)}`);
        return Buffer.from(await response.arrayBuffer());
    }

    public async send(message: OutgoingMessage): Promise<number> {
        const answer = await this.json<
            | {
                  timestamp?: string;
              }[]
            | {
                  timestamp?: string;
              }
        >('POST', '/v2/send', {
            number: this.accountId,
            recipients: [message.recipient],
            message: message.text,
            ...(message.files?.length ? { base64_attachments: message.files.map(toDataUrl) } : {}),
            ...(message.textMode ? { text_mode: message.textMode } : {}),
            ...(message.editTimestamp ? { edit_timestamp: message.editTimestamp } : {}),
            ...(message.quote
                ? {
                      quote_timestamp: message.quote.timestamp,
                      quote_author: message.quote.author,
                      quote_message: message.quote.text,
                  }
                : {}),
            ...(message.viewOnce ? { view_once: true } : {}),
        });
        const first = Array.isArray(answer) ? answer[0] : answer;
        return Number(first?.timestamp) || 0;
    }

    public async createPoll(recipient: string, question: string, answers: string[]): Promise<number> {
        const answer = await this.json<{
            timestamp?: string;
        }>('POST', `/v1/polls/${this.accountPath}`, {
            recipient,
            question,
            answers,
            allow_multiple_selections: false,
        });
        return Number(answer?.timestamp) || 0;
    }

    public async closePoll(recipient: string, timestamp: number): Promise<void> {
        await this.request('DELETE', `/v1/polls/${this.accountPath}`, {
            recipient,
            poll_timestamp: String(timestamp),
        });
    }

    public async deleteMessage(recipient: string, timestamp: number): Promise<void> {
        await this.request('DELETE', `/v1/remote-delete/${this.accountPath}`, { recipient, timestamp });
    }

    public async setTyping(recipient: string, typing: boolean): Promise<void> {
        await this.request(typing ? 'PUT' : 'DELETE', `/v1/typing-indicator/${this.accountPath}`, { recipient });
    }

    public async markAsRead(recipient: string, timestamp: number): Promise<void> {
        await this.request('POST', `/v1/receipts/${this.accountPath}`, {
            receipt_type: 'read',
            recipient,
            timestamp,
        });
    }

    public async getAttachment(id: string): Promise<Buffer> {
        const response = await this.request('GET', `/v1/attachments/${encodeURIComponent(id)}`);
        return Buffer.from(await response.arrayBuffer());
    }

    // ---- receiving ------------------------------------------------------------------------------------------

    private setStatus(connected: boolean, problem?: BackendProblem): void {
        this.connected = connected;
        this.events?.onStatus(connected, problem);
    }

    private retry(problem: BackendProblem): void {
        if (!this.events) {
            return;
        }
        this.setStatus(false, problem);
        const delay = Math.min(this.timing.reconnectMin * 2 ** this.failures, this.timing.reconnectMax);
        this.failures++;
        this.host.stopTimer(this.timer);
        this.timer = this.host.startTimer(() => void this.connect(), delay);
    }

    /** Finds the account and starts receiving. */
    private async connect(): Promise<void> {
        try {
            this.info = await this.getInfo();
            const accounts = await this.getAccounts();
            if (!this.events) {
                return;
            }
            const wanted = normalizeId(this.options.account);
            const found = wanted
                ? accounts.find(a => a.number === wanted || a.uuid === wanted)
                : accounts.length === 1
                  ? accounts[0]
                  : undefined;
            if (!found) {
                this.account = NO_ACCOUNT;
                return this.retry(
                    wanted
                        ? {
                              code: 'ACCOUNT_UNKNOWN',
                              message: `The account ${wanted} is not linked or registered on the server ${this.url}`,
                          }
                        : {
                              code: 'NO_ACCOUNT',
                              message: accounts.length
                                  ? 'The server has several Signal accounts: select one in the settings'
                                  : 'The server has no Signal account yet: scan the QR code in the settings with the Signal app',
                          },
                );
            }
            this.account = found;
        } catch (error) {
            return this.retry({ code: 'UNREACHABLE', message: errorText(error) });
        }

        if (this.info.mode === 'json-rpc') {
            this.openSocket();
        } else {
            await this.poll();
        }
    }

    private handleEvent(raw: unknown): void {
        if (!this.events) {
            return;
        }
        const error = (
            raw as {
                error?: unknown;
            } | null
        )?.error;
        if (error) {
            this.host.log.debug(`Error while receiving: ${JSON.stringify(error)}`);
            return;
        }
        this.events.onRaw?.(raw);
        const message = parseEnvelope(raw, this.account);
        if (message) {
            this.events.onMessage(message);
        }
    }

    /** json-rpc mode: the server pushes the messages. */
    private openSocket(): void {
        const socket = new WebSocket(`${this.url.replace(/^http/i, 'ws')}/v1/receive/${this.accountPath}`, {
            handshakeTimeout: this.timing.requestTimeout,
        });
        this.socket = socket;
        let alive = true;
        let reason = '';

        // Without own pings a connection that was cut (e.g. a restarted router) would look open for ever.
        const heartbeat = (): void => {
            if (!alive) {
                reason = 'the server does not respond anymore';
                socket.terminate();
                return;
            }
            alive = false;
            socket.ping();
            this.heartbeatTimer = this.host.startTimer(heartbeat, this.timing.heartbeat);
        };

        socket.on('open', () => {
            this.failures = 0;
            this.setStatus(true);
            this.heartbeatTimer = this.host.startTimer(heartbeat, this.timing.heartbeat);
        });
        socket.on('pong', () => (alive = true));
        socket.on('message', data => {
            alive = true;
            let event: unknown;
            try {
                // ws delivers text messages as Buffer
                event = JSON.parse((data as Buffer).toString('utf8'));
            } catch (error) {
                this.host.log.debug(`Cannot parse the received data: ${errorText(error)}`);
                return;
            }
            this.handleEvent(event);
        });
        socket.on('error', error => (reason = errorText(error)));
        socket.on('close', () => {
            this.host.stopTimer(this.heartbeatTimer);
            this.socket = null;
            this.retry({
                code: 'UNREACHABLE',
                message: `Connection to signal-cli-rest-api closed${reason ? `: ${reason}` : ''}`,
            });
        });
    }

    /** normal and native mode: ask for new messages. */
    private async poll(): Promise<void> {
        try {
            const events = await this.json<unknown[] | null>('GET', `/v1/receive/${this.accountPath}?timeout=1`);
            if (!this.events) {
                return;
            }
            this.failures = 0;
            if (!this.connected) {
                this.setStatus(true);
            }
            for (const event of events ?? []) {
                this.handleEvent(event);
            }
        } catch (error) {
            return this.retry({ code: 'UNREACHABLE', message: errorText(error) });
        }
        this.timer = this.host.startTimer(() => void this.poll(), Math.max(this.options.pollInterval, 1) * 1000);
    }
}
