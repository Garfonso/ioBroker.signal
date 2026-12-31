import assert from 'node:assert/strict';

import { parseEnvelope, toGroupId } from './envelope';

const ACCOUNT = { number: '+491700000001', uuid: '00000000-0000-4000-8000-000000000001' };
const ANNA = { number: '+491700000002', uuid: '00000000-0000-4000-8000-000000000002' };
const GROUP = Buffer.alloc(32, 7).toString('base64');

function fromAnna(dataMessage: object): object {
    return {
        account: ACCOUNT.number,
        envelope: {
            source: ANNA.number,
            sourceNumber: ANNA.number,
            sourceUuid: ANNA.uuid,
            sourceName: 'Anna',
            timestamp: 1000,
            serverReceivedTimestamp: 1100,
            dataMessage: { timestamp: 1000, ...dataMessage },
        },
    };
}

function fromOwnPhone(sentMessage: object): object {
    return {
        envelope: {
            source: ACCOUNT.number,
            sourceNumber: ACCOUNT.number,
            sourceUuid: ACCOUNT.uuid,
            timestamp: 1000,
            syncMessage: { sentMessage: { timestamp: 1000, ...sentMessage } },
        },
    };
}

describe('parseEnvelope', () => {
    it('reads a direct message', () => {
        const message = parseEnvelope(fromAnna({ message: ' Hello ' }), ACCOUNT);
        assert.deepEqual(message, {
            timestamp: 1000,
            receivedAt: 1100,
            sender: { uuid: ANNA.uuid, number: ANNA.number, name: 'Anna' },
            chatId: ANNA.uuid,
            isGroup: false,
            fromSelf: false,
            text: 'Hello',
            attachments: [],
        });
    });

    it('answers a group message into the group', () => {
        const message = parseEnvelope(
            fromAnna({ message: 'Hi', groupInfo: { groupId: GROUP, groupName: 'Family', type: 'DELIVER' } }),
            ACCOUNT,
        );
        assert.equal(message?.isGroup, true);
        assert.equal(message?.chatId, toGroupId(GROUP));
        assert.equal(message?.groupName, 'Family');
    });

    it('knows a sender who hides the phone number', () => {
        const raw = {
            envelope: { source: ANNA.uuid, sourceNumber: null, sourceUuid: ANNA.uuid, dataMessage: { message: 'x' } },
        };
        assert.deepEqual(parseEnvelope(raw, ACCOUNT)?.sender, { uuid: ANNA.uuid });
    });

    it('accepts Note to Self', () => {
        const message = parseEnvelope(
            fromOwnPhone({ message: 'light on', destinationNumber: ACCOUNT.number }),
            ACCOUNT,
        );
        assert.equal(message?.fromSelf, true);
        assert.equal(message?.chatId, ACCOUNT.number);
    });

    it('ignores what the owner writes to other people', () => {
        assert.equal(parseEnvelope(fromOwnPhone({ message: 'x', destinationUuid: ANNA.uuid }), ACCOUNT), null);
    });

    it('recognises what the owner writes into a group', () => {
        const message = parseEnvelope(fromOwnPhone({ message: 'x', groupInfo: { groupId: GROUP } }), ACCOUNT);
        assert.equal(message?.fromSelf, true);
        assert.equal(message?.isGroup, true);
    });

    it('reads votes, replies and attachments', () => {
        const vote = parseEnvelope(fromAnna({ pollVote: { targetSentTimestamp: 5, optionIndexes: [1] } }), ACCOUNT);
        assert.deepEqual(vote?.vote, { poll: 5, options: [1] });
        assert.equal(parseEnvelope(fromAnna({ message: 'x', quote: { id: 7 } }), ACCOUNT)?.quoted, 7);
        const file = parseEnvelope(
            fromAnna({ attachments: [{ id: 'a.m4a', contentType: 'audio/mp4', filename: null, isVoiceNote: true }] }),
            ACCOUNT,
        );
        assert.deepEqual(file?.attachments, [{ id: 'a.m4a', contentType: 'audio/mp4', isVoiceNote: true }]);
    });

    it('ignores everything that is not a new message', () => {
        for (const raw of [
            null,
            {},
            { envelope: {} },
            { envelope: { source: ANNA.number, typingMessage: { action: 'STARTED' } } },
            { envelope: { source: ANNA.number, receiptMessage: { isRead: true } } },
            { envelope: { source: ANNA.number, editMessage: { dataMessage: { message: 'x' } } } },
            fromAnna({ message: null }),
            fromAnna({ reaction: { emoji: '👍' } }),
            fromAnna({ remoteDelete: { timestamp: 1 } }),
        ]) {
            assert.equal(parseEnvelope(raw, ACCOUNT), null, JSON.stringify(raw));
        }
    });
});
