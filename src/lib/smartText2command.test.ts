import assert from 'node:assert/strict';

import { isSmartText2command, SmartText2command } from './smartText2command';

interface Request {
    requestId: string;
    sessionId: string;
    text: string;
    mode: string;
    language?: string;
    clarificationId?: string;
}

/**
 * Answers one request after the other.
 *
 * @param answers the answers
 */
function fake(...answers: object[]): {
    requests: Request[];
    send: (command: string, message: object) => Promise<unknown>;
} {
    const requests: Request[] = [];
    return {
        requests,
        send: (command, message) => {
            assert.equal(command, 'processText');
            requests.push(message as Request);
            return Promise.resolve(answers.shift());
        },
    };
}

describe('SmartText2command', () => {
    it('knows its instances', () => {
        assert.equal(isSmartText2command('smart-text2command.0'), true);
        assert.equal(isSmartText2command('system.adapter.smart-text2command.1'), true);
        assert.equal(isSmartText2command('text2command.0'), false);
        assert.equal(isSmartText2command(''), false);
    });

    it('sends only IDs that are allowed', async () => {
        const { requests, send } = fake({ status: 'success', response: ' Done. ' });
        const answer = await new SmartText2command('de').process('group.ab+/=|+49170', 'x'.repeat(1200), send);
        assert.deepEqual(answer, { text: 'Done.', handled: true });
        const [{ requestId, sessionId, text, mode, language }] = requests;
        assert.match(requestId, /^[A-Za-z0-9._:-]{1,100}$/);
        assert.match(sessionId, /^[A-Za-z0-9._:-]{1,100}$/);
        assert.equal(text.length, 1000);
        assert.equal(mode, 'execute');
        assert.equal(language, 'de');
    });

    it('answers a question only in the same conversation', async () => {
        const smart = new SmartText2command('en');
        const { requests, send } = fake(
            { status: 'clarification', response: 'Which room?', clarification: { id: 'q1' } },
            { status: 'success', response: 'other' },
            { status: 'success', response: '21 °C' },
            { status: 'success', response: 'new' },
        );
        assert.deepEqual(await smart.process('anna', 'temperature', send), { text: 'Which room?', handled: true });
        await smart.process('ben', 'light on', send);
        assert.equal((await smart.process('anna', 'kitchen', send)).text, '21 °C');
        await smart.process('anna', 'light off', send);
        assert.deepEqual(
            requests.map(r => r.clarificationId),
            [undefined, undefined, 'q1', undefined],
        );
        assert.equal(requests[0].sessionId, requests[2].sessionId);
        assert.notEqual(requests[0].sessionId, requests[1].sessionId);
        assert.notEqual(requests[0].requestId, requests[2].requestId);
    });

    it('takes a text that does not fit the question as a new command', async () => {
        const smart = new SmartText2command('en');
        const { requests, send } = fake(
            { status: 'clarification', response: 'Which room?', clarification: { id: 'q1' } },
            { status: 'clarification', errorCode: 'INVALID_SELECTION', response: '?', clarification: { id: 'q1' } },
            { status: 'success', response: 'Light is on' },
        );
        await smart.process('anna', 'temperature', send);
        assert.equal((await smart.process('anna', 'light on', send)).text, 'Light is on');
        assert.equal(requests[2].clarificationId, undefined);
    });

    it('reports what it did not understand and what went wrong', async () => {
        const smart = new SmartText2command('en');
        const rejected = fake({ status: 'rejected', errorCode: 'UNKNOWN_INTENT', response: 'Sorry' });
        assert.deepEqual(await smart.process('anna', 'tell a joke', rejected.send), { text: 'Sorry', handled: false });
        await assert.rejects(smart.process('anna', 'x', fake({ error: 'RATE_LIMITED' }).send), /RATE_LIMITED/);
    });

    it('does without the language if it is not supported', async () => {
        const smart = new SmartText2command('pl');
        const { requests, send } = fake(
            { error: 'Unsupported language' },
            { status: 'success', response: 'ok' },
            { status: 'success', response: 'ok' },
        );
        assert.equal((await smart.process('anna', 'x', send)).text, 'ok');
        await smart.process('anna', 'y', send);
        assert.deepEqual(
            requests.map(r => r.language),
            ['pl', undefined, undefined],
        );
    });
});
