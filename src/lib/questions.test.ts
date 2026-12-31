import assert from 'node:assert/strict';

import { fitsPoll, matchAnswer, QuestionManager, toNumberedText } from './questions';
import type { Recipient } from './recipients';
import type { IncomingMessage } from './types';

const ANNA: Recipient = {
    id: '+491700000002',
    name: 'Anna',
    kind: 'user',
    ids: ['+491700000002', 'uuid-anna'],
    receive: true,
    systemMessages: false,
    isDefault: false,
    source: 'config',
};

function from(uuid: string, content: Partial<IncomingMessage>): IncomingMessage {
    return {
        timestamp: 1,
        receivedAt: 1,
        sender: { uuid },
        chatId: uuid,
        isGroup: false,
        fromSelf: false,
        text: '',
        attachments: [],
        ...content,
    };
}

function manager(): QuestionManager {
    return new QuestionManager(
        {
            setTimeout: (callback, ms) => setTimeout(callback, ms) as unknown as ioBroker.Timeout,
            clearTimeout: timer => clearTimeout(timer as unknown as NodeJS.Timeout),
        },
        message => message.sender.uuid ?? '',
    );
}

describe('answers', () => {
    it('fit into a poll within the limits of Signal', () => {
        assert.equal(fitsPoll('Open?', ['Yes', 'No']), true);
        assert.equal(fitsPoll('Open?', ['Yes']), false);
        assert.equal(fitsPoll('Open?', ['Yes', 'Yes']), false);
        assert.equal(fitsPoll('Open?', ['Yes', 'x'.repeat(101)]), false);
        assert.equal(
            fitsPoll(
                'Open?',
                Array.from({ length: 11 }, (_, i) => `${i}`),
            ),
            false,
        );
    });

    it('are recognised by text and number', () => {
        assert.equal(matchAnswer('yes.', ['No', 'Yes']), 1);
        assert.equal(matchAnswer('1', ['No', 'Yes']), 0);
        assert.equal(matchAnswer('3', ['No', 'Yes']), -1);
        // the text wins over the number
        assert.equal(matchAnswer('2', ['2', '1']), 0);
        assert.equal(toNumberedText('Open?', ['Yes', 'No']), 'Open?\n\n1. Yes\n2. No');
    });
});

describe('QuestionManager', () => {
    it('takes a vote', async () => {
        const questions = manager();
        const result = questions.wait([{ recipient: ANNA, timestamp: 5, isPoll: true }], ['Yes', 'No'], 1000);
        assert.equal(questions.handle(from('uuid-anna', { vote: { poll: 4, options: [0] } })), false);
        assert.equal(questions.handle(from('uuid-anna', { vote: { poll: 5, options: [1] } })), true);
        assert.deepEqual(await result, { answer: 'No', index: 1, from: 'uuid-anna' });
    });

    it('takes a text only from the asked chat', async () => {
        const questions = manager();
        const result = questions.wait([{ recipient: ANNA, timestamp: 5, isPoll: false }], [], 1000);
        assert.equal(questions.handle(from('uuid-ben', { text: 'me' })), false);
        assert.equal(
            questions.handle(from('uuid-anna', { text: 'in the group', isGroup: true, chatId: 'group.x' })),
            false,
        );
        assert.equal(questions.handle(from('uuid-anna', { text: 'at eight' })), true);
        assert.deepEqual(await result, { answer: 'at eight', from: 'uuid-anna' });
        assert.equal(questions.handle(from('uuid-anna', { text: 'again' })), false);
    });

    it('leaves other texts to the normal processing', async () => {
        const questions = manager();
        const result = questions.wait([{ recipient: ANNA, timestamp: 5, isPoll: true }], ['Yes', 'No'], 20);
        assert.equal(questions.handle(from('uuid-anna', { text: 'light on' })), false);
        assert.deepEqual(await result, { timeout: true });
    });

    it('assigns a reply to the quoted question', async () => {
        const questions = manager();
        const first = questions.wait([{ recipient: ANNA, timestamp: 5, isPoll: false }], [], 1000);
        const second = questions.wait([{ recipient: ANNA, timestamp: 6, isPoll: false }], [], 1000);
        questions.handle(from('uuid-anna', { text: 'B', quoted: 6 }));
        questions.handle(from('uuid-anna', { text: 'A' }));
        assert.deepEqual(await second, { answer: 'B', from: 'uuid-anna' });
        assert.deepEqual(await first, { answer: 'A', from: 'uuid-anna' });
    });
});
