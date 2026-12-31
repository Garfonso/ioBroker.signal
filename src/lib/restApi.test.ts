import assert from 'node:assert/strict';

import { MockSignalServer } from '../../test/lib/mockServer';
import type { SignalError } from './errors';
import { dockerServerUrl, normalizeUrl, RestApiBackend, type RestApiOptions } from './restApi';
import type { BackendProblem, IncomingMessage } from './types';

const ANNA = '+491700000002';

function event(text: string): object {
    return {
        account: '+491700000001',
        envelope: { source: ANNA, sourceNumber: ANNA, dataMessage: { timestamp: Date.now(), message: text } },
    };
}

async function until(condition: () => boolean): Promise<void> {
    const end = Date.now() + 3000;
    while (!condition()) {
        assert.ok(Date.now() < end, 'timeout');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('normalizeUrl', () => {
    it('adds the scheme and removes the slash at the end', () => {
        assert.equal(normalizeUrl(' 192.168.1.10:8080/ '), 'http://192.168.1.10:8080');
        assert.equal(normalizeUrl('https://example.org/signal/'), 'https://example.org/signal');
        assert.throws(() => normalizeUrl(''), /not a valid URL/);
    });
});

describe('dockerServerUrl', () => {
    it('connects to the address the port is published on', () => {
        assert.equal(dockerServerUrl('0.0.0.0', 8099), 'http://127.0.0.1:8099');
        assert.equal(dockerServerUrl('192.168.1.10', 8080), 'http://192.168.1.10:8080');
    });
});

describe('RestApiBackend', () => {
    let server: MockSignalServer;
    let backend: RestApiBackend | undefined;
    const messages: IncomingMessage[] = [];
    const states: { connected: boolean; problem?: BackendProblem }[] = [];

    async function startServer(options?: ConstructorParameters<typeof MockSignalServer>[0]): Promise<void> {
        server = new MockSignalServer(options);
        await server.start();
    }

    function createBackend(options: Partial<RestApiOptions> = {}): RestApiBackend {
        backend = new RestApiBackend(
            {
                log: { debug: () => {}, info: () => {}, warn: () => {} },
                startTimer: (callback, ms) => setTimeout(callback, ms) as unknown as ioBroker.Timeout,
                stopTimer: timer => clearTimeout(timer as unknown as NodeJS.Timeout),
            },
            {
                url: server.url,
                account: '',
                pollInterval: 1,
                timing: { reconnectMin: 10, reconnectMax: 20, heartbeat: 30 },
                ...options,
            },
        );
        return backend;
    }

    function start(options?: Partial<RestApiOptions>): RestApiBackend {
        const created = createBackend(options);
        created.start({
            onMessage: message => messages.push(message),
            onStatus: (connected, problem) => states.push({ connected, problem }),
        });
        return created;
    }

    beforeEach(() => {
        messages.length = 0;
        states.length = 0;
    });

    afterEach(async () => {
        backend?.stop();
        backend = undefined;
        await server.stop();
    });

    it('receives over the websocket and reconnects', async () => {
        await startServer();
        const signal = start();
        await until(() => signal.connected);
        assert.equal(server.receivePath, '/v1/receive/+491700000001');
        server.emit(event('one'));
        await until(() => messages.length === 1);

        server.dropClients();
        await until(() => states.some(s => !s.connected));
        await until(() => signal.connected);
        server.emit(event('two'));
        await until(() => messages.length === 2);
        assert.deepEqual(
            messages.map(m => m.text),
            ['one', 'two'],
        );
    });

    it('stays connected while the server answers the pings', async () => {
        await startServer();
        const signal = start();
        await until(() => signal.connected);
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.deepEqual(states, [{ connected: true, problem: undefined }]);
    });

    it('notices a server that does not respond anymore', async () => {
        await startServer();
        const signal = start();
        await until(() => signal.connected);
        server.wss.clients.forEach(client => client.pause());
        await until(() => states.some(s => /does not respond/.test(s.problem?.message ?? '')));
    });

    it('polls in the normal mode', async () => {
        await startServer({ mode: 'normal' });
        server.emit(event('one'));
        const signal = start();
        await until(() => messages.length === 1);
        assert.equal(signal.connected, true);
    });

    it('waits for an account', async () => {
        await startServer({ accounts: [] });
        const signal = start();
        await until(() => states.length > 0);
        assert.equal(states[0].problem?.code, 'NO_ACCOUNT');
        // the user scans the QR code
        server.accounts = ['+491700000009'];
        await until(() => signal.connected);
        assert.equal(signal.account.number, '+491700000009');
    });

    it('does not guess the account', async () => {
        await startServer({ accounts: ['+491700000008', '+491700000009'] });
        start();
        await until(() => states.length > 0);
        assert.equal(states[0].problem?.code, 'NO_ACCOUNT');
        backend?.stop();
        states.length = 0;
        const signal = start({ account: '+49 170 0000009' });
        await until(() => signal.connected);
        backend?.stop();
        states.length = 0;
        start({ account: '+15550001' });
        await until(() => states.length > 0);
        assert.equal(states[0].problem?.code, 'ACCOUNT_UNKNOWN');
    });

    it('sends texts, files and edits', async () => {
        await startServer();
        const signal = start();
        await until(() => signal.connected);
        const timestamp = await signal.send({
            recipient: ANNA,
            text: 'Hello',
            files: [{ data: 'QUJD', contentType: 'image/png', fileName: 'a;b.png' }],
            textMode: 'styled',
            editTimestamp: 5,
        });
        assert.equal(timestamp, 1700000000001);
        assert.deepEqual(server.bodies('POST', '/v2/send'), [
            {
                number: '+491700000001',
                recipients: [ANNA],
                message: 'Hello',
                base64_attachments: ['data:image/png;filename=a_b.png;base64,QUJD'],
                text_mode: 'styled',
                edit_timestamp: 5,
            },
        ]);
    });

    it('tells why a request failed', async () => {
        await startServer({ polls: false });
        const signal = start();
        await until(() => signal.connected);
        server.failRecipients = [ANNA];
        await assert.rejects(signal.send({ recipient: ANNA, text: 'x' }), /400: Unregistered user/);
        await assert.rejects(
            signal.createPoll(ANNA, 'x', ['a', 'b']),
            (error: SignalError) => error.reason === 'NOT_SUPPORTED',
        );
        const offline = createBackend({ url: 'http://127.0.0.1:1' });
        await assert.rejects(offline.getInfo(), (error: SignalError) => error.reason === 'NOT_CONNECTED');
        signal.stop();
    });
});
