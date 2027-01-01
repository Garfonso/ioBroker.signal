/*
 * Created with @iobroker/create-adapter v4.3.0
 */
import * as utils from '@iobroker/adapter-core';
import type DockerPlugin from '@iobroker/plugin-docker';
import { join } from 'node:path';

import { errorText, SignalError, toCatalogError } from './lib/errors';
import { COMMANDS, HELP } from './lib/help';
import { extensionOf, isFileText, readMedia, type MediaHost } from './lib/media';
import { fitsPoll, QuestionManager, toNumberedText, type AnswerResult, type AskedMessage } from './lib/questions';
import { normalizeId, RecipientBook, splitRecipients, type Recipient } from './lib/recipients';
import { dockerServerUrl, RestApiBackend } from './lib/restApi';
import { isSmartText2command, SmartText2command } from './lib/smartText2command';
import type {
    BackendHost,
    BackendProblem,
    IncomingAttachment,
    IncomingMessage,
    OutgoingFile,
    SignalBackend,
    SignalGroup,
    StoredUser,
} from './lib/types';

/** How often contacts and groups are read again */
const ADDRESS_BOOK_INTERVAL = 60 * 60_000;
const CLEANUP_INTERVAL = 24 * 60 * 60_000;
const FILES_FOLDER = 'received';
/** An unknown sender gets this many attempts for the password per hour */
const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_WINDOW = 60 * 60_000;
const ASSISTANT_TIMEOUT = 120_000;
const SPEECH_TIMEOUT = 90_000;
/** The assistant takes at most this many pictures per question */
const ASSISTANT_MAX_IMAGES = 4;
const TEXT2COMMAND_TIMEOUT = 30_000;
/** The error of js-controller if the user may not do it */
const PERMISSION_ERROR = 'permissionError';

/** A message that may control ioBroker, with the permissions of an ioBroker user */
interface Command extends IncomingMessage {
    iobrokerUser: ioBroker.ObjectIDs.User;
}

interface ReceivedFile {
    attachment: IncomingAttachment;
    content: Buffer;
}

/** The message of `send`; `user`, `chatId`, `message` and `caption` are the names other messengers use */
interface SendRequest {
    text?: unknown;
    message?: unknown;
    caption?: unknown;
    recipient?: unknown;
    user?: unknown;
    chatId?: unknown;
    title?: unknown;
    file?: unknown;
    files?: unknown;
    contentType?: unknown;
    fileName?: unknown;
    textMode?: unknown;
    quote?: { timestamp?: unknown; author?: unknown; text?: unknown };
    viewOnce?: unknown;
    answers?: unknown;
    timeoutSec?: unknown;
    id?: unknown;
}

interface SendAnswer {
    ok: true;
    sent: number;
    id?: string;
    failed?: { recipient: string; error: string }[];
}

/** One sent message: where it went to and its timestamp */
interface SentMessage {
    recipient: string;
    timestamp: number;
}

/** The message of the notification-manager */
interface NotificationMessage {
    host: string;
    category: {
        name: string;
        description?: string;
        instances: Record<string, { messages: { message: string; ts: number }[] }>;
    };
}

function toText(value: unknown): string {
    return typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? `${value}`
          : '';
}

/**
 * The ID of sent messages: `<timestamp>@<recipient>`, several separated by commas. So `edit` and `delete` know the
 * recipient, also after a restart.
 *
 * @param sent the sent messages
 */
function toMessageId(sent: SentMessage[]): string {
    return sent.map(s => `${s.timestamp}@${s.recipient}`).join(',');
}

class Signal extends utils.Adapter {
    private backend: SignalBackend | null = null;
    private book = new RecipientBook([], false);
    private questions: QuestionManager;
    private logins: Record<string, StoredUser> = {};
    private signalGroups: SignalGroup[] = [];
    private problem: BackendProblem | null = null;
    private smartText2command: SmartText2command | null = null;
    /** Received messages are processed one after the other, so their states do not get mixed up */
    private queue: Promise<void> = Promise.resolve();
    private addressBookTimer: ioBroker.Interval | undefined;
    private cleanupTimer: ioBroker.Interval | undefined;
    private readonly attempts = new Map<string, number[]>();
    private t: (key: string, ...args: (string | number | boolean | null)[]) => string = key => key;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'signal',
        });
        this.questions = new QuestionManager(this.host4lib, message => this.book.nameOf(message));
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /** The functions of the adapter that the modules in lib need. */
    private get host4lib(): BackendHost {
        return {
            log: {
                debug: text => this.log.debug(text),
                info: text => this.log.info(text),
                warn: text => this.log.warn(text),
            },
            startTimer: (callback, ms) => this.setTimeout(callback, ms),
            stopTimer: timer => this.clearTimeout(timer),
        };
    }

    private get mediaHost(): MediaHost {
        return {
            allowLocalFiles: this.config.allowLocalFiles === true,
            readFileAsync: (adapter, path) => this.readFileAsync(adapter, path),
            getForeignStateAsync: id => this.getForeignStateAsync(id),
        };
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);
        const translator = await utils.I18n.init(join(__dirname, '..', 'admin'), this);
        this.t = (key, ...args) => translator.translate(key, ...args);

        this.logins = await this.readLogins();
        this.book = new RecipientBook(this.config.users ?? [], this.config.exposeContacts === true);
        this.book.setLogins(this.logins);

        await this.subscribeStatesAsync('communicate.response');
        await this.subscribeStatesAsync('communicate.responseJson');
        await this.subscribeStatesAsync('communicate.requestResponse');

        if (this.config.saveFiles && this.config.deleteFilesAfterDays > 0) {
            this.cleanupTimer = this.setInterval(() => void this.deleteOldFiles(), CLEANUP_INTERVAL);
            void this.deleteOldFiles();
        }

        if (isSmartText2command(this.config.text2command)) {
            const system = await this.getForeignObjectAsync('system.config');
            this.smartText2command = new SmartText2command(system?.common.language ?? '');
        }

        if (!this.serverUrl) {
            this.log.warn('Please enter the URL of your signal-cli-rest-api server in the settings');
            return;
        }
        try {
            this.backend = this.createBackend(this.serverUrl);
        } catch (error) {
            this.log.error(errorText(error));
            return;
        }
        if (this.config.dockerEnabled) {
            void this.registerDockerPort();
            await this.startContainer();
        }
        // null if the adapter was stopped in the meantime
        this.backend?.start({
            onMessage: message => {
                // the answer counts from everybody who was asked, also without the right to control ioBroker
                const isAnswer = this.questions.handle(message);
                if (!message.vote) {
                    this.enqueue(() => this.onSignalMessage(message, isAnswer));
                }
            },
            ...(this.config.storeRawRequest ? { onRaw: raw => this.storeRaw(raw) } : {}),
            onStatus: (connected, problem) => this.onStatus(connected, problem),
        });
    }

    /** The URL of the saved settings: of the own container or of an external server. */
    private get serverUrl(): string {
        return this.config.dockerEnabled
            ? dockerServerUrl(this.config.dockerBind, this.config.dockerPort)
            : this.config.url;
    }

    /** Reports the port of the container to js-controller 8 or newer, so that admin shows it as used. */
    private async registerDockerPort(): Promise<void> {
        if (!this.supportsFeature('CONTROLLER_USED_RESOURCES')) {
            return;
        }
        // the defaults of docker-compose.yaml
        const port = Number(this.config.dockerPort) || 8080;
        const bind = this.config.dockerBind || '127.0.0.1';
        try {
            await this.registerUsedResource('tcpPort', { port, bind });
        } catch (error) {
            // the backend is gone if the adapter was stopped in the meantime
            this.log[this.backend ? 'warn' : 'debug'](`Cannot report port ${port} as used: ${errorText(error)}`);
        }
    }

    /** Lets the docker plugin start the container of docker-compose.yaml. */
    private async startContainer(): Promise<void> {
        const plugin = this.getPluginInstance('docker') as DockerPlugin | null;
        this.log.info('Starting the signal-cli-rest-api container. The first start downloads the image (about 600 MB)');
        try {
            if (!plugin) {
                throw new Error('the docker plugin is not loaded');
            }
            await plugin.instanceIsReady();
        } catch (error) {
            // go on: the container may already run
            this.log.error(`Cannot start the signal-cli-rest-api container: ${errorText(error)}`);
        }
    }

    private createBackend(url: string): SignalBackend {
        return new RestApiBackend(this.host4lib, {
            url,
            account: this.config.account ?? '',
            pollInterval: Number(this.config.pollInterval) || 10,
        });
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback - Callback function
     */
    private onUnload(callback: () => void): void {
        try {
            this.clearInterval(this.addressBookTimer);
            this.clearInterval(this.cleanupTimer);
            this.questions.stop();
            this.backend?.stop();
            this.backend = null;
            void this.setState('info.connection', false, true, () => callback());
        } catch {
            callback();
        }
    }

    // ---- connection -----------------------------------------------------------------------------------------

    private onStatus(connected: boolean, problem?: BackendProblem): void {
        this.setStateChanged('info.connection', connected, true);
        if (connected) {
            this.problem = null;
            const { version, mode } = this.backend!.info!;
            this.log.info(`Connected to signal-cli-rest-api ${version} (mode ${mode})`);
            if (mode !== 'json-rpc') {
                this.log.info('Messages arrive faster if the server runs with MODE=json-rpc');
            }
            // before the first message: the server may only know the UUID of a user who is configured with a number
            this.enqueue(() => this.updateAddressBook());
            this.addressBookTimer ??= this.setInterval(() => void this.updateAddressBook(), ADDRESS_BOOK_INTERVAL);
            return;
        }
        if (problem) {
            // not at every attempt to connect
            const repeated = this.problem?.message === problem.message;
            this.problem = problem;
            this.log[repeated ? 'debug' : 'warn'](problem.message);
        }
    }

    private async updateAddressBook(): Promise<void> {
        if (!this.backend?.connected) {
            return;
        }
        try {
            const [contacts, groups] = await Promise.all([this.backend.getContacts(), this.backend.getGroups()]);
            this.signalGroups = groups;
            this.book.setAddressBook(contacts, groups);
            const list = Object.fromEntries(groups.map(g => [g.id, { name: g.name, members: g.members }]));
            await this.setStateChangedAsync('communicate.groups', JSON.stringify(list), true);
        } catch (error) {
            this.log.debug(`Cannot read contacts and groups: ${errorText(error)}`);
        }
    }

    private requireBackend(): SignalBackend {
        if (!this.backend) {
            throw new SignalError('NOT_CONNECTED', 'The adapter is not configured: enter the URL of the server');
        }
        return this.backend;
    }

    // ---- users ----------------------------------------------------------------------------------------------

    private async readLogins(): Promise<Record<string, StoredUser>> {
        const state = await this.getStateAsync('communicate.users');
        try {
            const users: unknown = JSON.parse(toText(state?.val) || '{}');
            return users && typeof users === 'object' ? (users as Record<string, StoredUser>) : {};
        } catch {
            this.log.warn('The state communicate.users is not valid: all users have to log in again');
            return {};
        }
    }

    private async saveLogins(): Promise<void> {
        this.book.setLogins(this.logins);
        await this.setState('communicate.users', JSON.stringify(this.logins), true);
    }

    /**
     * Whether the message may control ioBroker. Unknown senders never get an answer: the account may be the private
     * one of the user, whose friends do not know about ioBroker.
     *
     * @param message the received message
     */
    private isAccepted(message: IncomingMessage): boolean {
        if (message.isGroup) {
            return this.book.groupOf(message)?.receive === true;
        }
        if (message.fromSelf) {
            return this.config.noteToSelf === true;
        }
        return this.book.senderOf(message)?.receive === true;
    }

    /**
     * The ioBroker user whose permissions apply to a message. Without a valid user nothing is executed: a deleted or
     * disabled user must not get the permissions of the adapter.
     *
     * @param message the received message
     */
    private async iobrokerUserOf(message: IncomingMessage): Promise<ioBroker.ObjectIDs.User | undefined> {
        const id = this.book.iobrokerUserOf(message) || this.config.defaultIobrokerUser;
        const object = id ? await this.getForeignObjectAsync(id) : undefined;
        if (object?.type === 'user' && object.common.enabled !== false) {
            return object._id;
        }
        this.log.warn(
            `Message of ${this.book.nameOf(message)} ignored: the ioBroker user "${id}" does not exist or is disabled`,
        );
        return undefined;
    }

    /**
     * Handles "/password <phrase>" of a sender who is not known yet.
     *
     * @param message the received message
     * @returns true if the message was a login
     */
    private async login(message: IncomingMessage): Promise<boolean> {
        const phrase = message.text.match(/^\/(?:password|p)\s+(.+)$/s)?.[1].trim();
        if (!phrase || !this.config.password || message.isGroup || message.fromSelf) {
            return false;
        }
        const { uuid, number } = message.sender;
        const id = uuid || number;
        const ids = [uuid, number].filter((i): i is string => !!i);
        if (!id || this.book.isConfigured(ids)) {
            return false;
        }
        const now = Date.now();
        const attempts = (this.attempts.get(id) ?? []).filter(time => now - time < PASSWORD_WINDOW);
        if (attempts.length >= MAX_PASSWORD_ATTEMPTS) {
            this.log.warn(`Too many wrong passwords from ${this.book.nameOf(message)}: ignored for an hour`);
            return true;
        }
        if (phrase !== this.config.password) {
            this.attempts.set(id, [...attempts, now]);
            this.log.warn(`Wrong password from ${this.book.nameOf(message)}`);
            await this.reply(message, this.t('Wrong password'));
            return true;
        }
        this.attempts.delete(id);
        const name = this.book.nameOf(message);
        this.logins[id] = { name, ...(number ? { number } : {}), ...(uuid ? { uuid } : {}) };
        await this.saveLogins();
        this.log.info(`${name} logged in with the password`);
        await this.reply(message, this.t('Welcome %s', name));
        return true;
    }

    // ---- receiving ------------------------------------------------------------------------------------------

    private storeRaw(raw: unknown): void {
        void this.setState('communicate.requestRaw', JSON.stringify(raw), true);
    }

    private enqueue(action: () => Promise<void>): void {
        this.queue = this.queue
            .then(action)
            .catch(error => this.log.error(`Cannot process the received message: ${errorText(error)}`));
    }

    private async onSignalMessage(message: IncomingMessage, isAnswer: boolean): Promise<void> {
        if (!this.isAccepted(message)) {
            if (!isAnswer && !(await this.login(message))) {
                const { uuid, number } = message.sender;
                this.log.debug(
                    `Ignored a message of ${message.isGroup ? `the group ${message.chatId}` : number || uuid}: not enabled in the settings`,
                );
            }
            return;
        }
        // the password is not a command and must not appear in the states
        if (/^\/(?:password|p)\s/.test(message.text)) {
            await this.reply(message, this.t('You are already logged in'));
            return;
        }

        const age = Math.round((Date.now() - message.receivedAt) / 1000);
        if (this.config.maxMessageAgeSec > 0 && age > this.config.maxMessageAgeSec) {
            // e.g. "open the garage", sent while ioBroker was off
            this.log.warn(`Message of ${this.book.nameOf(message)} ignored, because it is ${age} seconds old`);
            await this.reply(message, this.t('Message ignored because it is too old: %s', message.text));
            return;
        }

        const iobrokerUser = await this.iobrokerUserOf(message);
        if (!iobrokerUser) {
            if (!isAnswer) {
                await this.reply(message, this.t('No permission'));
            }
            return;
        }
        const command: Command = { ...message, iobrokerUser };

        if (this.config.sendReadReceipts && !message.isGroup && !message.fromSelf) {
            this.backend
                ?.markAsRead(message.chatId, message.timestamp)
                .catch(error => this.log.debug(`Cannot send the read receipt: ${errorText(error)}`));
        }

        const files = await this.downloadAttachments(message);
        if (this.config.saveFiles) {
            for (const file of files) {
                await this.saveFile(message, file);
            }
        }

        const voice = files.find(f => f.attachment.isVoiceNote);
        if (voice && !message.text && !isAnswer) {
            // takes up to two minutes: do not block the next messages
            void this.onVoiceMessage(command, voice.content, voice.attachment.contentType).catch(error =>
                this.log.error(`Cannot process the voice message: ${errorText(error)}`),
            );
            return;
        }
        await this.onTextMessage(command, files, isAnswer);
    }

    /**
     * Writes the states and forwards the message.
     *
     * @param message the received message
     * @param files the downloaded attachments
     * @param isAnswer whether it was the answer to a question, which is not a command
     */
    private async onTextMessage(message: Command, files: ReceivedFile[], isAnswer: boolean): Promise<void> {
        const user = this.book.nameOf(message);
        await this.setState('communicate.requestChatId', message.chatId, true);
        await this.setState(
            'communicate.requestUserId',
            message.sender.uuid || message.sender.number || message.chatId,
            true,
        );
        await this.setState('communicate.requestMessageId', message.timestamp, true);
        await this.setState('communicate.requestIobrokerUser', message.iobrokerUser, true);
        await this.setState('communicate.request', `[${user}]${message.text}`, true);

        if (isAnswer || (message.text && (await this.onStateCommand(message)))) {
            return;
        }
        const images =
            this.config.assistantInstance && this.config.assistantMedia
                ? files.filter(f => f.attachment.contentType.startsWith('image/')).slice(0, ASSISTANT_MAX_IMAGES)
                : [];
        // smart-text2command cannot see a picture, so the text of a picture is a question for the assistant
        if (this.smartText2command && message.text && !images.length) {
            void this.askSmartText2command(this.smartText2command, message, user);
            return;
        }
        if (this.config.text2command && !this.smartText2command && message.text) {
            void this.askText2command(message, user);
        }
        if (this.config.assistantInstance && (message.text || images.length)) {
            void this.askAssistant(message, user, {
                text: message.text,
                ...(images.length
                    ? {
                          images: images.map(f => ({
                              data: f.content.toString('base64'),
                              mimeType: f.attachment.contentType,
                          })),
                      }
                    : {}),
            });
        }
    }

    private async onVoiceMessage(message: Command, content: Buffer, contentType: string): Promise<void> {
        const audio = {
            audio: content.toString('base64'),
            format: extensionOf(contentType).substring(1) || 'm4a',
        };
        if (!this.config.speechToText) {
            if (this.config.assistantInstance) {
                await this.askAssistant(message, this.book.nameOf(message), { text: '', ...audio });
            }
            return;
        }
        const instance = this.config.speechToText;
        let text = '';
        try {
            const answer = await this.sendToIfAlive<{ text?: string; error?: string }>(
                instance,
                'transcribe',
                audio,
                SPEECH_TIMEOUT,
            );
            if (answer.error) {
                throw new Error(answer.error);
            }
            // a full stop at the end would break commands
            text = (answer.text ?? '').trim().replace(/[.!]+$/, '');
        } catch (error) {
            this.log.warn(`${instance} cannot recognise the voice message: ${errorText(error)}`);
        }
        if (!text) {
            await this.reply(message, this.t('The voice message could not be recognised'));
            return;
        }
        await this.setState('communicate.requestVoiceText', text, true);
        if (this.config.speechToTextEcho) {
            await this.reply(message, `🎤 ${text}`);
        }
        this.enqueue(() => this.onTextMessage({ ...message, text }, [], false));
    }

    /**
     * "/state <id>" reads a state, "/state <id> <value>" writes it.
     *
     * @param message the received message
     * @returns true if the message was such a command
     */
    private async onStateCommand(message: Command): Promise<boolean> {
        const match = message.text.match(/^\/state\s+(\S+)(?:\s+(.+))?$/s);
        if (!match || !this.config.allowStates) {
            return false;
        }
        const [, id, value] = match;
        // js-controller checks the access rights of the state for this user
        const options = { user: message.iobrokerUser };
        let answer: string;
        try {
            if (!(await this.mayUseStates(message.iobrokerUser, value === undefined ? 'read' : 'write'))) {
                throw new Error(PERMISSION_ERROR);
            }
            const object = await this.getForeignObjectAsync(id, options);
            if (object?.type !== 'state') {
                answer = this.t('State %s not found', id);
            } else if (value === undefined) {
                const state = await this.getForeignStateAsync(id, options);
                answer = state ? `${state.val}${object.common.unit ? ` ${object.common.unit}` : ''}` : '-';
            } else {
                const newValue = this.convertValue(value.trim(), object.common.type);
                await this.setForeignStateAsync(id, newValue, false, options);
                answer = this.t('Done');
            }
        } catch (error) {
            const text = errorText(error);
            answer = text === PERMISSION_ERROR ? this.t('No permission') : this.t('Error: %s', text);
        }
        await this.reply(message, answer);
        return true;
    }

    /**
     * Whether the groups of a user may read or write states at all. js-controller does not check this: it only checks
     * the access rights of the single state, and a state without any is open for everybody.
     *
     * @param user the ioBroker user
     * @param operation what the user wants to do
     */
    private async mayUseStates(user: ioBroker.ObjectIDs.User, operation: 'read' | 'write'): Promise<boolean> {
        if (user === 'system.user.admin') {
            return true;
        }
        // the list of commands is only used for the admin
        const permissions = await this.calculatePermissionsAsync(user, {});
        return permissions.state?.[operation] === true;
    }

    private convertValue(value: string, type: ioBroker.CommonType): ioBroker.StateValue {
        const word = value.toLowerCase();
        if (type === 'boolean') {
            if (['true', 'on', '1', this.t('on')].includes(word)) {
                return true;
            }
            if (['false', 'off', '0', this.t('off')].includes(word)) {
                return false;
            }
            throw new Error(this.t('%s is not a valid value', value));
        }
        const number = value === '' ? NaN : Number(value.replace(',', '.'));
        if (type === 'number') {
            if (isNaN(number)) {
                throw new Error(this.t('%s is not a valid value', value));
            }
            return number;
        }
        if (type === 'mixed' && !isNaN(number)) {
            return number;
        }
        return value;
    }

    /**
     * Sends an answer into the chat of a received message. A failure is only logged.
     *
     * @param message the received message
     * @param text the answer
     */
    private async reply(message: IncomingMessage, text: string): Promise<void> {
        try {
            await this.requireBackend().send({ recipient: message.chatId, text });
        } catch (error) {
            this.log.error(`Cannot answer ${this.book.nameOf(message)}: ${errorText(error)}`);
        }
    }

    // ---- files ----------------------------------------------------------------------------------------------

    private async downloadAttachments(message: IncomingMessage): Promise<ReceivedFile[]> {
        const wanted = message.attachments.filter(
            a =>
                this.config.saveFiles ||
                (a.isVoiceNote && (this.config.speechToText || this.config.assistantInstance)) ||
                (a.contentType.startsWith('image/') && this.config.assistantInstance && this.config.assistantMedia),
        );
        const files: ReceivedFile[] = [];
        for (const attachment of wanted) {
            try {
                files.push({ attachment, content: await this.requireBackend().getAttachment(attachment.id) });
            } catch (error) {
                this.log.warn(`Cannot download the attachment ${attachment.id}: ${errorText(error)}`);
            }
        }
        return files;
    }

    private async saveFile(message: IncomingMessage, file: ReceivedFile): Promise<void> {
        const { attachment, content } = file;
        const original = (attachment.fileName || attachment.id).replace(/[^\w.-]/g, '_').slice(-100);
        const name = /\.\w+$/.test(original) ? original : `${original}${extensionOf(attachment.contentType)}`;
        const path = `${FILES_FOLDER}/${message.timestamp}_${name}`;
        try {
            await this.writeFileAsync(this.namespace, path, content);
            await this.setState('communicate.pathFile', `iobfile://${this.namespace}/${path}`, true);
        } catch (error) {
            this.log.error(`Cannot save the file ${name}: ${errorText(error)}`);
        }
    }

    private async deleteOldFiles(): Promise<void> {
        const limit = Date.now() - this.config.deleteFilesAfterDays * 24 * 60 * 60_000;
        try {
            for (const entry of await this.readDirAsync(this.namespace, FILES_FOLDER)) {
                const timestamp = parseInt(entry.file, 10);
                if (!entry.isDir && timestamp && timestamp < limit) {
                    await this.delFileAsync(this.namespace, `${FILES_FOLDER}/${entry.file}`);
                }
            }
        } catch (error) {
            // the folder does not exist before the first file
            this.log.debug(`Cannot delete old files: ${errorText(error)}`);
        }
    }

    // ---- other adapters -------------------------------------------------------------------------------------

    /**
     * Sends a message to another instance and waits for the answer.
     *
     * @param instance the instance of the settings
     * @param command the command
     * @param message the message
     * @param timeout how long to wait in ms
     * @param user the ioBroker user who wants it. The instance gets it as `obj.user` with js-controller 7.2.5 or newer,
     * and decides itself whether it respects the permissions
     */
    private async sendToIfAlive<T>(
        instance: string,
        command: string,
        message: object,
        timeout: number,
        user?: ioBroker.ObjectIDs.User,
    ): Promise<T> {
        const id = instance.replace(/^system\.adapter\./, '');
        const alive = await this.getForeignStateAsync(`system.adapter.${id}.alive`);
        if (!alive?.val) {
            throw new Error(`the instance ${id} is not running`);
        }
        const answer: unknown = await this.sendToAsync(id, command, message, { timeout, ...(user ? { user } : {}) });
        return (answer ?? {}) as T;
    }

    /**
     * Asks smart-text2command, and the assistant if it did not understand the text.
     *
     * @param smart the client
     * @param message the received message
     * @param user the name of the sender
     */
    private async askSmartText2command(smart: SmartText2command, message: Command, user: string): Promise<void> {
        const conversation = `${message.chatId}|${message.sender.uuid || message.sender.number}`;
        let text = '';
        try {
            const answer = await smart.process(conversation, message.text, (command, request) =>
                this.sendToIfAlive(
                    this.config.text2command,
                    command,
                    request,
                    TEXT2COMMAND_TIMEOUT,
                    message.iobrokerUser,
                ),
            );
            text = answer.text;
            if (answer.handled) {
                if (text) {
                    await this.reply(message, text);
                }
                return;
            }
        } catch (error) {
            this.log.warn(`No answer from ${this.config.text2command}: ${errorText(error)}`);
        }
        if (this.config.assistantInstance) {
            await this.askAssistant(message, user, { text: message.text });
        } else if (text) {
            await this.reply(message, text);
        }
    }

    private async askText2command(message: Command, user: string): Promise<void> {
        try {
            const answer = await this.sendToIfAlive<{ response?: unknown }>(
                this.config.text2command,
                'send',
                { text: message.text.replace(/\//g, '#').replace(/_/g, ' '), id: message.chatId, user },
                TEXT2COMMAND_TIMEOUT,
                message.iobrokerUser,
            );
            const text = toText(answer.response);
            if (text) {
                await this.reply(message, text);
            }
        } catch (error) {
            this.log.warn(`No answer from ${this.config.text2command}: ${errorText(error)}`);
        }
    }

    private async askAssistant(message: Command, user: string, question: object): Promise<void> {
        const typing = (on: boolean): void => {
            this.backend
                ?.setTyping(message.chatId, on)
                .catch(error => this.log.debug(`Cannot show the typing indicator: ${errorText(error)}`));
        };
        typing(true);
        try {
            const answer = await this.sendToIfAlive<{ answer?: string; error?: string; heard?: string }>(
                this.config.assistantInstance,
                'ask',
                {
                    ...question,
                    source: `signal:${user}`,
                    user,
                    chatId: message.chatId,
                    userId: message.sender.uuid || message.sender.number || message.chatId,
                },
                ASSISTANT_TIMEOUT,
                message.iobrokerUser,
            );
            const text = answer.answer || answer.error;
            if (text) {
                await this.reply(message, answer.heard ? `🎤 ${answer.heard}\n\n${text}` : text);
            }
        } catch (error) {
            this.log.warn(`No answer from ${this.config.assistantInstance}: ${errorText(error)}`);
            await this.reply(message, this.t('The assistant did not answer'));
        } finally {
            typing(false);
        }
    }

    // ---- sending --------------------------------------------------------------------------------------------

    private recipientsOf(request: SendRequest): Recipient[] {
        const names = splitRecipients(request.recipient ?? request.chatId ?? request.user);
        const recipients = names.length ? names.map(name => this.book.resolve(name)) : this.book.defaults();
        if (!recipients.length) {
            throw new SignalError('BAD_REQUEST', 'No recipient: name one or add a user in the settings');
        }
        return recipients.filter((r, i) => recipients.findIndex(other => other.id === r.id) === i);
    }

    private async filesOf(request: SendRequest): Promise<OutgoingFile[]> {
        const list: unknown[] = Array.isArray(request.files) ? [...(request.files as unknown[])] : [];
        if (request.file !== undefined && request.file !== null && request.file !== '') {
            list.unshift(request.file);
        }
        const defaults = {
            contentType: toText(request.contentType) || undefined,
            fileName: toText(request.fileName) || undefined,
        };
        return Promise.all(list.map(file => readMedia(file, this.mediaHost, defaults)));
    }

    private textModeOf(request: SendRequest): 'normal' | 'styled' {
        const mode = toText(request.textMode) || this.config.textMode;
        return mode === 'styled' ? 'styled' : 'normal';
    }

    private async sendMessage(input: unknown): Promise<SendAnswer> {
        const request: SendRequest = input && typeof input === 'object' ? { ...input } : { text: input };
        let text = toText(request.text ?? request.message);
        if (isFileText(text)) {
            request.files = [text.trim(), ...(Array.isArray(request.files) ? (request.files as unknown[]) : [])];
            text = '';
        }
        text ||= toText(request.caption);
        const title = toText(request.title);
        if (title) {
            text = text ? `${title}\n\n${text}` : title;
        }

        const backend = this.requireBackend();
        const recipients = this.recipientsOf(request);
        const files = await this.filesOf(request);
        if (!text && !files.length) {
            throw new SignalError('BAD_REQUEST', 'Nothing to send: text or file is missing');
        }
        const quote = request.quote?.timestamp
            ? {
                  timestamp: Number(request.quote.timestamp),
                  author: toText(request.quote.author),
                  text: toText(request.quote.text),
              }
            : undefined;

        const sent: SentMessage[] = [];
        const failed: { recipient: string; error: string }[] = [];
        let firstError: unknown;
        for (const recipient of recipients) {
            try {
                const timestamp = await backend.send({
                    recipient: recipient.id,
                    text,
                    files,
                    textMode: this.textModeOf(request),
                    ...(quote ? { quote } : {}),
                    ...(request.viewOnce === true ? { viewOnce: true } : {}),
                });
                sent.push({ recipient: recipient.id, timestamp });
            } catch (error) {
                firstError ??= error;
                failed.push({ recipient: recipient.name, error: errorText(error) });
                this.log.error(`Cannot send the message to ${recipient.name}: ${errorText(error)}`);
            }
        }
        if (!sent.length) {
            throw firstError;
        }
        const last = sent[sent.length - 1];
        await this.setState('communicate.botSendChatId', last.recipient, true);
        await this.setState('communicate.botSendMessageId', last.timestamp, true);
        return { ok: true, sent: sent.length, id: toMessageId(sent), ...(failed.length ? { failed } : {}) };
    }

    private async askQuestion(input: unknown): Promise<AnswerResult> {
        const request: SendRequest = input && typeof input === 'object' ? { ...input } : { text: input };
        const text = toText(request.text ?? request.message).trim();
        if (!text) {
            throw new SignalError('BAD_REQUEST', 'The text of the question is missing');
        }
        const answers = Array.isArray(request.answers)
            ? (request.answers as unknown[]).map(a => toText(a).trim()).filter(a => !!a)
            : [];
        const backend = this.requireBackend();
        const recipients = this.recipientsOf(request);
        const files = await this.filesOf(request);

        const messages: AskedMessage[] = [];
        let firstError: unknown;
        for (const recipient of recipients) {
            try {
                messages.push(await this.sendQuestion(backend, recipient, text, answers, files, request));
            } catch (error) {
                firstError ??= error;
                this.log.error(`Cannot send the question to ${recipient.name}: ${errorText(error)}`);
            }
        }
        if (!messages.length) {
            throw firstError;
        }

        const seconds =
            Number(request.timeoutSec) > 0 ? Number(request.timeoutSec) : this.config.answerTimeoutSec || 60;
        const result = await this.questions.wait(messages, answers, seconds * 1000);
        for (const message of messages) {
            if (message.isPoll) {
                // nobody should vote anymore
                this.backend
                    ?.closePoll(message.recipient.id, message.timestamp)
                    .catch(error => this.log.debug(`Cannot close the poll: ${errorText(error)}`));
            }
        }
        return result;
    }

    private async sendQuestion(
        backend: SignalBackend,
        recipient: Recipient,
        text: string,
        answers: string[],
        files: OutgoingFile[],
        request: SendRequest,
    ): Promise<AskedMessage> {
        if (this.config.usePolls && fitsPoll(text, answers)) {
            try {
                if (files.length) {
                    await backend.send({ recipient: recipient.id, text: '', files });
                }
                return { recipient, timestamp: await backend.createPoll(recipient.id, text, answers), isPoll: true };
            } catch (error) {
                if (!(error instanceof SignalError) || error.reason !== 'NOT_SUPPORTED') {
                    throw error;
                }
                this.log.debug('The server does not support polls: sending a numbered list. Please update it');
                files = [];
            }
        }
        const timestamp = await backend.send({
            recipient: recipient.id,
            text: toNumberedText(text, answers),
            files,
            textMode: this.textModeOf(request),
        });
        return { recipient, timestamp, isPoll: false };
    }

    /**
     * The sent messages that are meant by an ID of `send`, or by a timestamp together with a recipient.
     *
     * @param request the message of `edit` or `delete`
     */
    private sentMessagesOf(request: SendRequest): SentMessage[] {
        const list = toText(request.id)
            .split(',')
            .map(part => part.trim().match(/^(\d+)(?:@(.+))?$/))
            .filter((match): match is RegExpMatchArray => !!match);
        if (!list.length) {
            throw new SignalError('BAD_REQUEST', 'The id of the message is missing or wrong');
        }
        return list.flatMap(([, timestamp, recipient]) =>
            recipient
                ? [{ recipient, timestamp: Number(timestamp) }]
                : this.recipientsOf(request).map(r => ({ recipient: r.id, timestamp: Number(timestamp) })),
        );
    }

    private async editMessage(request: SendRequest): Promise<{ ok: true; id: string }> {
        const text = toText(request.text);
        if (!text) {
            throw new SignalError('BAD_REQUEST', 'The new text is missing');
        }
        const messages = this.sentMessagesOf(request);
        for (const { recipient, timestamp } of messages) {
            await this.requireBackend().send({
                recipient,
                text,
                editTimestamp: timestamp,
                textMode: this.textModeOf(request),
            });
        }
        return { ok: true, id: toMessageId(messages) };
    }

    private async deleteMessage(request: SendRequest): Promise<{ ok: true }> {
        for (const { recipient, timestamp } of this.sentMessagesOf(request)) {
            await this.requireBackend().deleteMessage(recipient, timestamp);
        }
        return { ok: true };
    }

    private async sendNotification(notification: NotificationMessage): Promise<{ sent: boolean }> {
        const recipients = this.book.forSystemMessages();
        if (!recipients.length) {
            this.log.warn('Cannot send the notification: no recipient for system messages in the settings');
            return { sent: false };
        }
        const { name, description, instances } = notification.category;
        const lines = Object.entries(instances ?? {}).map(([id, { messages }]) => {
            const newest = [...messages].sort((a, b) => b.ts - a.ts)[0];
            const text = newest ? `${new Date(newest.ts).toLocaleString()} ${newest.message}` : '';
            return `${id.replace(/^system\.adapter\./, '')}: ${text}`;
        });
        try {
            await this.sendMessage({
                recipient: recipients.map(r => r.id),
                title: name,
                text: [description, `${notification.host}:`, ...lines].filter(line => !!line).join('\n'),
                textMode: 'normal',
            });
            return { sent: true };
        } catch {
            // already logged
            return { sent: false };
        }
    }

    // ---- states ---------------------------------------------------------------------------------------------

    /**
     * Is called if a subscribed state changes
     *
     * @param id - State ID
     * @param state - State object
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack) {
            return;
        }
        const name = id.substring(this.namespace.length + 1);
        const value = toText(state.val);
        try {
            if (!value) {
                // nothing to send
            } else if (name === 'communicate.response') {
                const { recipient, text } = this.book.splitMention(value);
                await this.sendMessage({ text, ...(recipient ? { recipient: recipient.id } : {}) });
            } else if (name === 'communicate.responseJson') {
                await this.sendMessage(this.parseJson(value));
            } else if (name === 'communicate.requestResponse') {
                const chat = toText((await this.getStateAsync('communicate.requestChatId'))?.val);
                if (!chat) {
                    throw new Error('no message was received yet');
                }
                await this.sendMessage({ text: value, recipient: chat });
            }
        } catch (error) {
            this.log.error(`Cannot send ${name}: ${errorText(error)}`);
        }
        await this.setState(name, { val: state.val, ack: true });
    }

    private parseJson(text: string): object {
        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch (error) {
            throw new SignalError('BAD_REQUEST', `Invalid JSON: ${errorText(error)}`);
        }
        if (!value || typeof value !== 'object') {
            throw new SignalError('BAD_REQUEST', 'The JSON must be an object like the message of "send"');
        }
        return value;
    }

    // ---- messages -------------------------------------------------------------------------------------------

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (typeof obj !== 'object' || !obj?.command) {
            return;
        }
        let answer: unknown;
        try {
            answer = await this.processMessage(obj.command, obj.message);
        } catch (error) {
            this.log.debug(`${obj.command} of ${obj.from} failed: ${errorText(error)}`);
            answer = toCatalogError(error);
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, answer as ioBroker.MessagePayload, obj.callback);
        }
    }

    private async processMessage(command: string, message: unknown): Promise<unknown> {
        const request = (message && typeof message === 'object' ? message : {}) as SendRequest & { url?: unknown };
        switch (command) {
            case 'help':
                return { help: HELP, commands: COMMANDS };
            case 'send':
            case 'message.send':
                return this.sendMessage(message);
            case 'ask':
            case 'message.ask':
                return this.askQuestion(message);
            case 'getRecipients':
            case 'message.getRecipients':
                return this.getRecipients();
            case 'edit':
            case 'message.edit':
                return this.editMessage(request);
            case 'delete':
            case 'message.delete':
                return this.deleteMessage(request);
            case 'sendNotification':
                return this.sendNotification(message as NotificationMessage);
            case 'getHealth':
                return this.getHealth();
            case 'testConnection':
                return this.testConnection(toText(request.url));
            case 'getAccounts':
                return this.getAccountOptions(toText(request.url));
            case 'getContacts':
                return this.getContactOptions();
            case 'getQrCode':
                return this.getQrCode(toText(request.url));
            case 'removeLogins':
                this.logins = {};
                await this.saveLogins();
                return { result: this.t('All users who logged in with the password were removed') };
            default:
                throw new SignalError('NOT_SUPPORTED', `Unknown command "${command}"`);
        }
    }

    private getRecipients(): object {
        const defaults = new Set(this.book.defaults().map(r => r.id));
        return {
            recipients: this.book.list().map(r => ({
                id: r.id,
                name: r.name,
                kind: r.kind,
                ...(defaults.has(r.id) ? { default: true } : {}),
            })),
        };
    }

    /** What the user has to repair and admin cannot see: a missing URL or account. */
    private getHealth(): { findings: ioBroker.HealthFinding[] } {
        const findings: ioBroker.HealthFinding[] = [];
        if (!this.serverUrl) {
            findings.push({
                check: 'noServer',
                severity: 'error',
                lens: 'config',
                title: this.t('Signal is not configured'),
                message: this.t('Enter the URL of the signal-cli-rest-api server in the settings'),
            });
        } else if (this.problem?.code === 'NO_ACCOUNT' || this.problem?.code === 'ACCOUNT_UNKNOWN') {
            findings.push({
                check: 'noAccount',
                severity: 'error',
                lens: 'config',
                title: this.t('No Signal account'),
                message: this.t('Link the server to your Signal account or select an existing account in the settings'),
            });
        }
        return { findings };
    }

    // ---- settings -------------------------------------------------------------------------------------------

    /**
     * Runs a request with the URL that is entered in the settings but not saved yet.
     *
     * @param url the URL of the form, empty for the own container
     * @param action the request
     */
    private async withServer<T>(url: string, action: (backend: SignalBackend) => Promise<T>): Promise<T> {
        const backend = this.createBackend(url || this.serverUrl);
        try {
            return await action(backend);
        } finally {
            backend.stop();
        }
    }

    private async testConnection(url: string): Promise<object> {
        try {
            return await this.withServer(url, async backend => {
                const { version, mode } = await backend.getInfo();
                const accounts = await backend.getAccounts();
                const names = accounts.map(a => a.number || a.uuid).join(', ');
                const lines = [
                    this.t('Connected: signal-cli-rest-api %s, mode %s', version, mode),
                    names ? this.t('Accounts: %s', names) : this.t('No account yet: scan the QR code'),
                ];
                if (mode !== 'json-rpc') {
                    lines.push(this.t('Recommendation: start the server with MODE=json-rpc'));
                }
                return { result: lines.join('. ') };
            });
        } catch (error) {
            return { error: errorText(error) };
        }
    }

    private async getAccountOptions(url: string): Promise<{ value: string; label: string }[]> {
        try {
            const accounts = await this.withServer(url, backend => backend.getAccounts());
            return accounts.map(a => ({ value: a.number || a.uuid, label: a.number || a.uuid }));
        } catch (error) {
            this.log.debug(`Cannot read the accounts: ${errorText(error)}`);
            return [];
        }
    }

    private async getContactOptions(): Promise<{ value: string; label: string }[]> {
        if (!this.backend?.connected) {
            return [];
        }
        try {
            const contacts = await this.backend.getContacts();
            const people = contacts
                .map(c => ({ value: normalizeId(c.number || c.uuid || ''), name: c.name }))
                .filter(c => !!c.value)
                .map(c => ({ value: c.value, label: c.name ? `${c.name} (${c.value})` : c.value }))
                .sort((a, b) => a.label.localeCompare(b.label));
            const groups = this.signalGroups.map(g => ({ value: g.id, label: `👥 ${g.name || g.id}` }));
            return [...groups, ...people];
        } catch (error) {
            this.log.debug(`Cannot read the contacts: ${errorText(error)}`);
            return [];
        }
    }

    /**
     * The picture for the settings, empty on an error: an image cannot show a text.
     *
     * @param url the URL of the form
     */
    private async getQrCode(url: string): Promise<string> {
        try {
            const png = await this.withServer(url, backend => backend.getLinkQrCode('ioBroker'));
            return `data:image/png;base64,${png.toString('base64')}`;
        } catch (error) {
            this.log.error(`Cannot get the QR code: ${errorText(error)}`);
            return '';
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Signal(options);
} else {
    // otherwise start the instance directly
    (() => new Signal())();
}
