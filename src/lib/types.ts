/** Types that are shared by the backends, the adapter and the tests. */

/** A setting of the users table (`native.users`). */
export interface UserConfig {
    /** Whether this row is used */
    enabled: boolean;
    /** The name shown in the states and used in `sendTo` */
    name: string;
    /** Phone number (+49...), ACI (UUID), username or group ID (group....) */
    id: string;
    /** Whether messages of this user (or of all members of this group) are processed */
    receive: boolean;
    /** Whether the notifications of the notification-manager go to this recipient */
    systemMessages: boolean;
    /** Whether messages without a recipient go to this recipient */
    isDefault: boolean;
    /** The ioBroker user (`system.user.anna`) whose permissions apply to the commands; empty = the default user */
    iobrokerUser?: string;
}

/** A user who logged in with the password (state `communicate.users`). */
export interface StoredUser {
    name: string;
    number?: string;
    uuid?: string;
}

/** A contact of the Signal account. */
export interface SignalContact {
    name: string;
    number?: string;
    uuid?: string;
    username?: string;
}

/** A group of the Signal account. */
export interface SignalGroup {
    /** The ID used for sending: `group.<base64>` */
    id: string;
    name: string;
    members: number;
}

/** An account registered or linked on the server. */
export interface SignalAccount {
    /** Phone number, empty for accounts without one */
    number: string;
    /** The ACI (UUID); older servers do not report it */
    uuid: string;
}

/** A file to send. */
export interface OutgoingFile {
    /** The content as base64, without a `data:` prefix */
    data: string;
    contentType: string;
    fileName?: string;
}

/** A message to one recipient. */
export interface OutgoingMessage {
    recipient: string;
    text: string;
    files?: OutgoingFile[];
    /** `styled` = *italic*, **bold**, ~strikethrough~, ||spoiler||, `monospace` */
    textMode?: 'normal' | 'styled';
    /** Timestamp of a sent message that this one replaces */
    editTimestamp?: number;
    /** The message that is answered */
    quote?: { timestamp: number; author: string; text: string };
    viewOnce?: boolean;
}

/** An attachment of a received message. */
export interface IncomingAttachment {
    /** The ID for downloading it from the server */
    id: string;
    contentType: string;
    fileName?: string;
    size?: number;
    isVoiceNote: boolean;
    caption?: string;
}

/** A received message, independent of the backend. */
export interface IncomingMessage {
    /** Timestamp of the sender, which is also the ID of the message */
    timestamp: number;
    /** When the server received the message; the clock of the sender may be wrong */
    receivedAt: number;
    sender: { uuid?: string; number?: string; name?: string };
    /** Where an answer goes to: the group or the sender */
    chatId: string;
    isGroup: boolean;
    groupName?: string;
    /** Written by the owner of the account on another device */
    fromSelf: boolean;
    text: string;
    attachments: IncomingAttachment[];
    /** Vote in a poll */
    vote?: { poll: number; options: number[] };
    /** Timestamp of the message this one replies to */
    quoted?: number;
}

/** What the adapter knows about the server. */
export interface BackendInfo {
    version: string;
    mode: string;
}

/** Why the backend cannot work; a condition that lasts until the user does something. */
export type ProblemCode = 'NO_ACCOUNT' | 'ACCOUNT_UNKNOWN' | 'UNREACHABLE';

/** A problem with a text for the log. */
export interface BackendProblem {
    code: ProblemCode;
    message: string;
}

/** What the backend reports to the adapter. */
export interface BackendEvents {
    onMessage(message: IncomingMessage): void;
    /** The unparsed envelope of every received event */
    onRaw?(raw: unknown): void;
    onStatus(connected: boolean, problem?: BackendProblem): void;
}

/** The functions of the adapter a backend needs. */
export interface BackendHost {
    log: { debug(text: string): void; info(text: string): void; warn(text: string): void };
    startTimer(callback: () => void, ms: number): ioBroker.Timeout | undefined;
    stopTimer(timer: ioBroker.Timeout | undefined): void;
}

/** Connection to the Signal network. The adapter only knows this interface, so other backends can be added. */
export interface SignalBackend {
    /** The account in use, empty as long as none was found */
    readonly account: SignalAccount;
    readonly info: BackendInfo | null;
    readonly connected: boolean;

    start(events: BackendEvents): void;
    stop(): void;

    getInfo(): Promise<BackendInfo>;
    getAccounts(): Promise<SignalAccount[]>;
    getContacts(): Promise<SignalContact[]>;
    getGroups(): Promise<SignalGroup[]>;
    /** QR code as PNG that links the server to an existing Signal account */
    getLinkQrCode(deviceName: string): Promise<Buffer>;

    /** Sends a message and returns its timestamp */
    send(message: OutgoingMessage): Promise<number>;
    /** Sends a poll and returns its timestamp */
    createPoll(recipient: string, question: string, answers: string[]): Promise<number>;
    closePoll(recipient: string, timestamp: number): Promise<void>;
    deleteMessage(recipient: string, timestamp: number): Promise<void>;
    setTyping(recipient: string, typing: boolean): Promise<void>;
    markAsRead(recipient: string, timestamp: number): Promise<void>;
    getAttachment(id: string): Promise<Buffer>;
}
