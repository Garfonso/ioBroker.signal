import assert from 'node:assert/strict';

import type { SignalError } from './errors';
import { normalizeId, RecipientBook, splitRecipients } from './recipients';
import type { IncomingMessage, UserConfig } from './types';

const ANNA = { number: '+491700000002', uuid: '00000000-0000-4000-8000-000000000002' };
const BEN = { number: '+491700000003', uuid: '00000000-0000-4000-8000-000000000003' };
const GROUP_ID = `group.${Buffer.from(Buffer.alloc(32, 7).toString('base64')).toString('base64')}`;

function user(name: string, id: string, options: Partial<UserConfig> = {}): UserConfig {
    return { enabled: true, name, id, receive: true, systemMessages: false, isDefault: false, ...options };
}

function message(sender: IncomingMessage['sender'], chatId = '', isGroup = false): IncomingMessage {
    return {
        timestamp: 1,
        receivedAt: 1,
        sender,
        chatId: chatId || sender.uuid || '',
        isGroup,
        fromSelf: false,
        text: 'x',
        attachments: [],
    };
}

function reasonOf(action: () => unknown): string {
    try {
        action();
    } catch (error) {
        return (error as SignalError).reason;
    }
    return '';
}

describe('normalizeId', () => {
    it('cleans phone numbers and keeps everything else', () => {
        assert.equal(normalizeId(' +49 (170) 000-0002 '), ANNA.number);
        assert.equal(normalizeId('0049 170 0000002'), ANNA.number);
        assert.equal(normalizeId(ANNA.uuid.toUpperCase()), ANNA.uuid);
        assert.equal(normalizeId('anna.42'), 'anna.42');
        assert.equal(normalizeId(GROUP_ID), GROUP_ID);
    });
});

describe('splitRecipients', () => {
    it('separates by comma and semicolon, not by space', () => {
        assert.deepEqual(splitRecipients('Anna Smith, Ben;Carl'), ['Anna Smith', 'Ben', 'Carl']);
        assert.deepEqual(splitRecipients(['Anna', ' ', 5]), ['Anna', '5']);
        assert.deepEqual(splitRecipients(undefined), []);
    });
});

describe('RecipientBook', () => {
    it('finds the sender by the UUID if only the number is configured', () => {
        const book = new RecipientBook([user('Anna', '+49 170 0000002')], false);
        assert.equal(book.senderOf(message({ uuid: ANNA.uuid })), undefined);
        book.setAddressBook([{ name: 'A. Smith', ...ANNA }], []);
        assert.equal(book.senderOf(message({ uuid: ANNA.uuid }))?.name, 'Anna');
    });

    it('resolves IDs, names and parts of names', () => {
        const book = new RecipientBook([user('Anna Smith', ANNA.number), user('Ben Smith', BEN.number)], false);
        assert.equal(book.resolve('anna smith').id, ANNA.number);
        assert.equal(book.resolve('@Ben').id, BEN.number);
        assert.equal(book.resolve('+49 170 0000003').name, 'Ben Smith');
        assert.equal(book.resolve('+15550001').id, '+15550001');
        assert.equal(book.resolve(GROUP_ID).kind, 'group');
        assert.equal(
            reasonOf(() => book.resolve('Smith')),
            'AMBIGUOUS',
        );
        assert.equal(
            reasonOf(() => book.resolve('Carl')),
            'NOT_FOUND',
        );
    });

    it('hides the address book unless it is enabled', () => {
        const contacts = [{ name: 'Carl', number: '+15550001' }];
        const hidden = new RecipientBook([], false);
        hidden.setAddressBook(contacts, []);
        assert.equal(hidden.list().length, 0);
        const exposed = new RecipientBook([], true);
        exposed.setAddressBook(contacts, [{ id: GROUP_ID, name: 'Family', members: 3 }]);
        assert.deepEqual(
            exposed.list().map(r => [r.name, r.receive]),
            [
                ['Carl', false],
                ['Family', false],
            ],
        );
        assert.equal(exposed.defaults().length, 0);
    });

    it('sends to the marked recipients, otherwise to all users but not to groups', () => {
        const rows = [user('Anna', ANNA.number), user('Ben', BEN.number), user('Family', GROUP_ID)];
        assert.deepEqual(
            new RecipientBook(rows, false).defaults().map(r => r.name),
            ['Anna', 'Ben'],
        );
        rows[2].isDefault = true;
        assert.deepEqual(
            new RecipientBook(rows, false).defaults().map(r => r.name),
            ['Family'],
        );
    });

    it('lets the settings win over a login', () => {
        const book = new RecipientBook([user('Anna', ANNA.number, { enabled: false })], false);
        book.setAddressBook([{ name: 'Anna', ...ANNA }], []);
        book.setLogins({ [ANNA.uuid]: { name: 'Anna', uuid: ANNA.uuid }, [BEN.uuid]: { name: 'Ben', uuid: BEN.uuid } });
        assert.equal(book.senderOf(message({ uuid: ANNA.uuid })), undefined);
        assert.equal(book.senderOf(message({ uuid: BEN.uuid }))?.receive, true);
    });

    it('takes the ioBroker user of the sender, then the one of the group', () => {
        const anna = message({ uuid: ANNA.uuid }, GROUP_ID, true);
        const ben = message({ uuid: BEN.uuid }, GROUP_ID, true);
        const rows = [
            user('Family', GROUP_ID, { iobrokerUser: 'system.user.family' }),
            user('Anna', ANNA.number, { iobrokerUser: 'system.user.anna', enabled: false }),
            user('Ben', BEN.number, { iobrokerUser: '' }),
        ];
        const book = new RecipientBook(rows, false);
        book.setAddressBook([{ name: 'Anna', ...ANNA }], []);
        // also if the row is not active, otherwise Anna would get the permissions of the group
        assert.equal(book.iobrokerUserOf(anna), 'system.user.anna');
        assert.equal(book.iobrokerUserOf(ben), 'system.user.family');
        assert.equal(book.iobrokerUserOf(message({ uuid: BEN.uuid })), undefined);
    });

    it('reads "@Name text" with the longest name', () => {
        const book = new RecipientBook([user('Anna', ANNA.number), user('Anna Smith', BEN.number)], false);
        const { recipient, text } = book.splitMention('@anna smith good morning');
        assert.equal(recipient?.id, BEN.number);
        assert.equal(text, 'good morning');
        assert.deepEqual(book.splitMention('@nobody hi'), { text: '@nobody hi' });
    });
});
