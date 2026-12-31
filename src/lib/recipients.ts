/** Who can send messages to ioBroker, and who is meant by a name. */
import { SignalError } from './errors';
import type { IncomingMessage, SignalContact, SignalGroup, StoredUser, UserConfig } from './types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_RE = /^\+\d{5,15}$/;
const GROUP_RE = /^group\.[A-Za-z0-9+/=]{20,}$/;
/** A Signal username always ends with a dot and at least two digits */
const USERNAME_RE = /^[a-z_][a-z0-9_]{2,31}\.\d{2,10}$/i;

/** A possible recipient. */
export interface Recipient {
    /** The ID used for sending */
    id: string;
    name: string;
    kind: 'user' | 'group';
    /** Every ID that belongs to this recipient: number, UUID, username or group ID */
    ids: string[];
    /** Messages of this user or group are processed */
    receive: boolean;
    systemMessages: boolean;
    isDefault: boolean;
    /** From the settings, from a login with the password, or only from the address book */
    source: 'config' | 'login' | 'account';
}

/**
 * Brings phone numbers and UUIDs to the form Signal uses, leaves everything else unchanged.
 *
 * @param id the input of the user
 */
export function normalizeId(id: string): string {
    const trimmed = String(id ?? '').trim();
    if (UUID_RE.test(trimmed)) {
        return trimmed.toLowerCase();
    }
    const digits = trimmed.replace(/[\s()/.-]/g, '').replace(/^00/, '+');
    return PHONE_RE.test(digits) ? digits : trimmed;
}

/**
 * Whether Signal can send to this text without looking up a name.
 *
 * @param id the normalized ID
 */
export function isSignalId(id: string): boolean {
    return PHONE_RE.test(id) || UUID_RE.test(id) || GROUP_RE.test(id) || USERNAME_RE.test(id);
}

/**
 * Splits a list of recipients. Names can contain spaces, so only commas and semicolons separate them.
 *
 * @param value one recipient, several in one text, or a list
 */
export function splitRecipients(value: unknown): string[] {
    const list = Array.isArray(value) ? value : [value];
    return list
        .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
        .flatMap(v => String(v).split(/[,;]/))
        .map(v => v.trim())
        .filter(v => !!v);
}

export class RecipientBook {
    private contacts: SignalContact[] = [];
    private groups: SignalGroup[] = [];
    private logins: Record<string, StoredUser> = {};
    private recipients: Recipient[] = [];

    /**
     * @param config the table of the settings
     * @param exposeContacts whether all contacts and groups of the account can be found by their names
     */
    public constructor(
        private readonly config: UserConfig[],
        private readonly exposeContacts: boolean,
    ) {
        this.rebuild();
    }

    /**
     * Contacts and groups of the account, to find the other IDs of a user and the names.
     *
     * @param contacts the contacts
     * @param groups the groups
     */
    public setAddressBook(contacts: SignalContact[], groups: SignalGroup[]): void {
        this.contacts = contacts;
        this.groups = groups;
        this.rebuild();
    }

    /**
     * The users who logged in with the password.
     *
     * @param logins the users by their ID
     */
    public setLogins(logins: Record<string, StoredUser>): void {
        this.logins = logins;
        this.rebuild();
    }

    private contactOf(ids: string[]): SignalContact | undefined {
        return this.contacts.find(
            c =>
                (c.uuid && ids.includes(c.uuid)) ||
                (c.number && ids.includes(c.number)) ||
                (c.username && ids.includes(c.username)),
        );
    }

    /**
     * All IDs of a person, starting with the given ones.
     *
     * @param ids the known IDs
     */
    private allIds(ids: string[]): string[] {
        const contact = this.contactOf(ids);
        return [
            ...new Set([...ids, contact?.uuid, contact?.number, contact?.username].filter((i): i is string => !!i)),
        ];
    }

    private rebuild(): void {
        const list: Recipient[] = [];
        const known = (ids: string[]): boolean => list.some(r => r.ids.some(id => ids.includes(id)));

        for (const user of this.config) {
            const id = normalizeId(user.id);
            if (!user.enabled || !id) {
                continue;
            }
            const isGroup = GROUP_RE.test(id);
            const ids = isGroup ? [id] : this.allIds([id]);
            const accountName = isGroup ? this.groups.find(g => g.id === id)?.name : this.contactOf(ids)?.name;
            list.push({
                id,
                name: user.name?.trim() || accountName || id,
                kind: isGroup ? 'group' : 'user',
                ids,
                receive: user.receive === true,
                systemMessages: user.systemMessages === true,
                isDefault: user.isDefault === true,
                source: 'config',
            });
        }
        for (const [id, user] of Object.entries(this.logins)) {
            const ids = this.allIds([id, user.uuid, user.number].filter((i): i is string => !!i));
            // the settings win, e.g. to block somebody who knows the password
            if (this.isConfigured(ids)) {
                continue;
            }
            list.push({
                id,
                name: user.name || id,
                kind: 'user',
                ids,
                receive: true,
                systemMessages: false,
                isDefault: false,
                source: 'login',
            });
        }
        if (this.exposeContacts) {
            for (const contact of this.contacts) {
                const ids = [contact.uuid, contact.number, contact.username].filter((i): i is string => !!i);
                if (ids.length && contact.name && !known(ids)) {
                    list.push(this.fromAccount(ids, contact.name, 'user'));
                }
            }
            for (const group of this.groups) {
                if (group.name && !known([group.id])) {
                    list.push(this.fromAccount([group.id], group.name, 'group'));
                }
            }
        }
        this.recipients = list;
    }

    private fromAccount(ids: string[], name: string, kind: 'user' | 'group'): Recipient {
        return {
            id: ids[0],
            name,
            kind,
            ids,
            receive: false,
            systemMessages: false,
            isDefault: false,
            source: 'account',
        };
    }

    /**
     * Whether the settings have a row for one of the IDs, also a disabled one.
     *
     * @param ids the IDs of a person
     */
    public isConfigured(ids: string[]): boolean {
        return this.rowsOf(ids).length > 0;
    }

    private rowsOf(ids: string[]): UserConfig[] {
        return this.config.filter(user => {
            const id = normalizeId(user.id);
            return !!id && this.allIds([id]).some(i => ids.includes(i));
        });
    }

    /**
     * The ioBroker user that is selected for the sender, otherwise the one of the group. Rows that are not active count
     * too: otherwise a person with few permissions would get more of them in a group by being switched off.
     *
     * @param message the received message
     */
    public iobrokerUserOf(message: IncomingMessage): string | undefined {
        const sender = [message.sender.uuid, message.sender.number].filter((i): i is string => !!i);
        const rows = [...this.rowsOf(sender), ...(message.isGroup ? this.rowsOf([message.chatId]) : [])];
        return rows.find(row => !!row.iobrokerUser)?.iobrokerUser;
    }

    public list(): Recipient[] {
        return this.recipients;
    }

    /** Where messages without a recipient go to: the marked ones, otherwise every known user (not the groups). */
    public defaults(): Recipient[] {
        const marked = this.recipients.filter(r => r.isDefault);
        return marked.length ? marked : this.recipients.filter(r => r.kind === 'user' && r.source !== 'account');
    }

    /** The recipients of system notifications. */
    public forSystemMessages(): Recipient[] {
        return this.recipients.filter(r => r.systemMessages);
    }

    /**
     * The sender of a message.
     *
     * @param message the received message
     */
    public senderOf(message: IncomingMessage): Recipient | undefined {
        const ids = [message.sender.uuid, message.sender.number].filter((i): i is string => !!i);
        return this.recipients.find(r => r.kind === 'user' && r.ids.some(id => ids.includes(id)));
    }

    /**
     * The group of a message.
     *
     * @param message the received message
     */
    public groupOf(message: IncomingMessage): Recipient | undefined {
        return message.isGroup ? this.recipients.find(r => r.id === message.chatId) : undefined;
    }

    /**
     * The name of a sender: from the settings, the address book or the profile.
     *
     * @param message the received message
     */
    public nameOf(message: IncomingMessage): string {
        const { uuid, number, name } = message.sender;
        const ids = [uuid, number].filter((i): i is string => !!i);
        return this.senderOf(message)?.name || this.contactOf(ids)?.name || name || number || uuid || 'unknown';
    }

    /**
     * Finds the recipient that is meant by a name or an ID.
     *
     * @param text name, number, UUID, username or group ID
     */
    public resolve(text: string): Recipient {
        const id = normalizeId(text);
        const byId = this.recipients.find(r => r.ids.includes(id));
        if (byId) {
            return byId;
        }
        if (isSignalId(id)) {
            const kind = GROUP_RE.test(id) ? 'group' : 'user';
            return { ...this.fromAccount([id], id, kind), ids: kind === 'user' ? this.allIds([id]) : [id] };
        }
        const wanted = text.trim().replace(/^@/, '').toLowerCase();
        const exact = this.recipients.filter(r => r.name.toLowerCase() === wanted);
        const found = exact.length ? exact : this.recipients.filter(r => r.name.toLowerCase().includes(wanted));
        if (!wanted || !found.length) {
            throw new SignalError(
                'NOT_FOUND',
                `Unknown recipient "${text}"`,
                this.recipients.map(r => r.name),
            );
        }
        if (found.length > 1) {
            throw new SignalError(
                'AMBIGUOUS',
                `Several recipients match "${text}"`,
                found.map(r => r.name),
            );
        }
        return found[0];
    }

    /**
     * Finds the recipient at the start of "@Name text".
     *
     * @param text the text written to a state
     */
    public splitMention(text: string): {
        recipient?: Recipient;
        text: string;
    } {
        if (text.startsWith('@')) {
            const lower = text.toLowerCase();
            const match = [...this.recipients]
                .sort((a, b) => b.name.length - a.name.length)
                .find(r => lower.startsWith(`@${r.name.toLowerCase()} `));
            if (match) {
                return { recipient: match, text: text.substring(match.name.length + 2).trim() };
            }
        }
        return { text };
    }
}
