const path = require('path');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');
const { MockSignalServer } = require('./lib/mockServer');

const TESTER = 'system.adapter.test.0';
const OWNER = '+491700000001';
const ANNA = { number: '+491700000002', uuid: '00000000-0000-4000-8000-000000000002', name: 'Anna' };
const BEN = { number: '+491700000003', uuid: '00000000-0000-4000-8000-000000000003', name: 'Ben' };
const INTERNAL_GROUP = Buffer.alloc(32, 7).toString('base64');
const GROUP = `group.${Buffer.from(INTERNAL_GROUP).toString('base64')}`;

/**
 * An event as signal-cli sends it
 *
 * @param {typeof ANNA} sender
 * @param {object} content
 * @param {number} [timestamp]
 */
function messageOf(sender, content, timestamp = Date.now()) {
    return {
        account: OWNER,
        envelope: {
            source: sender.uuid,
            // the phone number is hidden, as it is the default of Signal
            sourceNumber: null,
            sourceUuid: sender.uuid,
            sourceName: sender.name,
            timestamp,
            serverReceivedTimestamp: timestamp,
            dataMessage: { timestamp, ...content },
        },
    };
}

/**
 * @template T
 * @param {string} what
 * @param {() => Promise<T> | T} check
 * @returns {Promise<NonNullable<T>>}
 */
async function until(what, check) {
    const end = Date.now() + 8000;
    for (;;) {
        const result = await check();
        if (result) {
            return result;
        }
        if (Date.now() > end) {
            throw new Error(`Timeout: ${what}`);
        }
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}

const pause = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('with a signal server', getHarness => {
            /** @type {import('@iobroker/testing/build/tests/integration/lib/harness').TestHarness} */
            let harness;
            /** @type {MockSignalServer} */
            let server;
            let messageId = 1000;

            /**
             * Like sendTo of a script
             *
             * @param {string} command
             * @param {any} message
             * @returns {Promise<any>}
             */
            function sendTo(command, message) {
                const id = ++messageId;
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error(`No answer to ${command}`)), 8000);
                    const onState = (/** @type {string} */ key, /** @type {any} */ state) => {
                        if (key === `messagebox.${TESTER}` && state.callback?.ack && state.callback.id === id) {
                            clearTimeout(timer);
                            harness.removeListener('stateChange', onState);
                            resolve(state.message);
                        }
                    };
                    harness.on('stateChange', onState);
                    harness['dbConnection'].pushMessage(
                        'system.adapter.signal.0',
                        /** @type {any} */ ({
                            command,
                            message,
                            from: TESTER,
                            callback: { message, id, ack: false, time: Date.now() },
                        }),
                        () => {},
                    );
                });
            }

            const valueOf = async (/** @type {string} */ id) => (await harness.states.getStateAsync(`signal.0.${id}`))?.val;
            const sentTexts = () => server.bodies('POST', '/v2/send').map(body => [body.recipients[0], body.message]);

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                server = new MockSignalServer({
                    contacts: [
                        { number: ANNA.number, uuid: ANNA.uuid, name: ANNA.name },
                        { number: BEN.number, uuid: BEN.uuid, name: BEN.name },
                    ],
                    groups: [{ id: GROUP, internal_id: INTERNAL_GROUP, name: 'Family', members: [OWNER, ANNA.number] }],
                });
                await server.start();
                await harness.enableSendTo();
                await harness.states.setStateAsync(`${TESTER}.alive`, { val: true, ack: true });
                await harness.changeAdapterConfig('signal', {
                    native: {
                        url: server.url,
                        password: 'open sesame',
                        text2command: 'test.0',
                        allowStates: true,
                        saveFiles: true,
                        users: [
                            {
                                enabled: true,
                                name: 'Anna',
                                id: ANNA.number,
                                receive: true,
                                isDefault: false,
                                systemMessages: true,
                            },
                        ],
                    },
                });
                // answers like text2command
                harness.on('stateChange', (key, /** @type {any} */ state) => {
                    if (key === `messagebox.${TESTER}` && state.command === 'send' && !state.callback?.ack) {
                        harness['dbConnection'].pushMessage(
                            state.from,
                            /** @type {any} */ ({
                                command: 'send',
                                message: { ...state.message, response: `OK: ${state.message.text}` },
                                from: TESTER,
                                callback: { ...state.callback, ack: true },
                            }),
                            () => {},
                        );
                    }
                });
                await harness.startAdapterAndWait(true);
                await until('groups', async () => String(await valueOf('communicate.groups')).includes('Family'));
            });

            after(async () => {
                await server.stop();
            });

            beforeEach(() => {
                server.requests.length = 0;
            });

            it('answers help', async () => {
                const answer = await sendTo('help', {});
                assert.match(answer.help, /ioBroker\.signal/);
                for (const { command, standard } of answer.commands) {
                    assert.ok(answer.help.includes(command), command);
                    assert.ok(!standard || standard.startsWith('message.'), command);
                }
                assert.equal((await sendTo('nonsense', {})).reason, 'NOT_SUPPORTED');
                assert.deepEqual(await sendTo('getHealth', {}), { findings: [] });
            });

            it('sends, edits and deletes messages', async () => {
                assert.deepEqual(await sendTo('message.getRecipients', {}), {
                    recipients: [{ id: ANNA.number, name: 'Anna', kind: 'user', default: true }],
                });
                const answer = await sendTo('message.send', { text: 'Hello', title: 'Greeting', recipient: 'anna' });
                assert.equal(answer.ok, true);
                assert.equal(answer.sent, 1);
                assert.deepEqual(sentTexts(), [[ANNA.number, 'Greeting\n\nHello']]);

                assert.equal((await sendTo('edit', { id: answer.id, text: 'Bye' })).ok, true);
                const edit = server.bodies('POST', '/v2/send')[1];
                assert.equal(`${edit.edit_timestamp}@${edit.recipients[0]}`, answer.id);
                assert.equal((await sendTo('delete', { id: answer.id })).ok, true);
                assert.equal(server.bodies('DELETE', '/v1/remote-delete/').length, 1);
            });

            it('reports why a message was not sent', async () => {
                assert.equal((await sendTo('send', { text: 'x', recipient: 'Nobody' })).reason, 'NOT_FOUND');
                assert.equal((await sendTo('send', {})).reason, 'BAD_REQUEST');
                assert.equal((await sendTo('send', { file: '/etc/hostname' })).reason, 'NOT_ALLOWED');
                server.failRecipients = [ANNA.number];
                const answer = await sendTo('send', 'x');
                server.failRecipients = [];
                assert.equal(answer.reason, 'SEND_FAILED');
                assert.match(answer.error, /Unregistered user/);
            });

            it('sends through the states and confirms them', async () => {
                const states = {
                    response: '@Anna from the state',
                    responseJson: '{"text": "from JSON"}',
                };
                for (const [name, val] of Object.entries(states)) {
                    await harness.states.setStateAsync(`signal.0.communicate.${name}`, { val, ack: false });
                    await until(`ack of ${name}`, async () => {
                        const state = await harness.states.getStateAsync(`signal.0.communicate.${name}`);
                        return state?.ack && state.val === val;
                    });
                }
                assert.deepEqual(sentTexts(), [
                    [ANNA.number, 'from the state'],
                    [ANNA.number, 'from JSON'],
                ]);
            });

            it('passes a message on to text2command and sends the answer', async () => {
                server.emit(messageOf(ANNA, { message: 'light on' }));
                await until('answer', () => sentTexts().length === 1);
                assert.deepEqual(sentTexts(), [[ANNA.uuid, 'OK: light on']]);
                assert.equal(await valueOf('communicate.request'), '[Anna]light on');
                assert.equal(await valueOf('communicate.requestChatId'), ANNA.uuid);
            });

            it('ignores unknown senders and groups without an answer', async () => {
                const before = await valueOf('communicate.request');
                server.emit(messageOf(BEN, { message: 'open the door' }));
                server.emit(messageOf(BEN, { message: '/state signal.0.info.connection' }));
                server.emit(messageOf(ANNA, { message: 'dinner?', groupInfo: { groupId: INTERNAL_GROUP } }));
                await pause(500);
                assert.equal(await valueOf('communicate.request'), before);
                assert.deepEqual(sentTexts(), []);
            });

            it('ignores old messages, but says so', async () => {
                const before = await valueOf('communicate.request');
                server.emit(messageOf(ANNA, { message: 'open the garage' }, Date.now() - 3600000));
                await until('answer', () => sentTexts().length === 1);
                assert.match(sentTexts()[0][1], /open the garage/);
                assert.equal(await valueOf('communicate.request'), before);
            });

            it('waits for the answer to a poll and to a text question', async () => {
                const poll = sendTo('ask', { text: 'Close the shutters?', answers: ['Yes', 'No'] });
                await until('poll', () => server.bodies('POST', '/v1/polls/').length === 1);
                await pause(100);
                server.emit(
                    messageOf(ANNA, { pollVote: { targetSentTimestamp: server.timestamp, optionIndexes: [1] } }),
                );
                assert.deepEqual(await poll, { answer: 'No', index: 1, from: 'Anna' });
                await until('closed poll', () => server.bodies('DELETE', '/v1/polls/').length === 1);

                const question = sendTo('ask', { text: 'When?', recipient: 'Anna' });
                await until('question', () => sentTexts().length === 1);
                await pause(100);
                server.emit(messageOf(ANNA, { message: 'at eight' }));
                assert.deepEqual(await question, { answer: 'at eight', from: 'Anna' });

                assert.deepEqual(await sendTo('ask', { text: 'Anybody?', timeoutSec: 0.2 }), { timeout: true });
            });

            it('reads and writes states', async () => {
                server.emit(messageOf(ANNA, { message: '/state signal.0.info.connection' }));
                await until('answer', () => sentTexts().length === 1);
                assert.equal(sentTexts()[0][1], 'true');
                server.emit(messageOf(ANNA, { message: '/state signal.0.communicate.nothing 5' }));
                await until('answer', () => sentTexts().length === 2);
                assert.match(sentTexts()[1][1], /signal\.0\.communicate\.nothing/);
            });

            it('stores received files under a safe name', async () => {
                server.attachments['a.png'] = Buffer.from('picture');
                server.emit(
                    messageOf(ANNA, {
                        attachments: [{ id: 'a.png', contentType: 'image/png', filename: '../../evil name.png' }],
                    }),
                );
                const file = String(await until('file', () => valueOf('communicate.pathFile')));
                assert.match(file, /^iobfile:\/\/signal\.0\/received\/\d+_[\w.-]+\.png$/);
                assert.ok(!file.includes('/../'));
            });

            it('delivers messages of the notification-manager', async () => {
                const answer = await sendTo('sendNotification', {
                    host: 'system.host.test',
                    category: {
                        name: 'Disk full',
                        description: 'No space left',
                        instances: { 'system.adapter.x.0': { messages: [{ message: '99 %', ts: Date.now() }] } },
                    },
                });
                assert.deepEqual(answer, { sent: true });
                assert.match(sentTexts()[0][1], /^Disk full\n\nNo space left\nsystem\.host\.test:\nx\.0: .*99 %$/s);
            });

            it('accepts a user with the password and forgets the user again', async () => {
                server.emit(messageOf(BEN, { message: '/password wrong' }));
                await until('refusal', () => sentTexts().length === 1);
                assert.equal(await valueOf('communicate.users'), '{}');
                server.emit(messageOf(BEN, { message: '/password open sesame' }));
                await until('login', async () => String(await valueOf('communicate.users')).includes(BEN.uuid));
                server.emit(messageOf(BEN, { message: 'hello' }));
                await until('message', async () => (await valueOf('communicate.request')) === '[Ben]hello');
                // the password must not appear in a state
                assert.ok(!String(await valueOf('communicate.request')).includes('sesame'));

                await sendTo('removeLogins', {});
                server.emit(messageOf(BEN, { message: 'hello again' }));
                await pause(300);
                assert.equal(await valueOf('communicate.request'), '[Ben]hello');
            });

            it('answers the settings page', async () => {
                assert.match((await sendTo('testConnection', { url: server.url })).result, /0\.102/);
                assert.ok((await sendTo('testConnection', { url: 'http://127.0.0.1:1' })).error);
                assert.deepEqual(await sendTo('getAccounts', { url: server.url }), [{ value: OWNER, label: OWNER }]);
                assert.match(await sendTo('getQrCode', { url: server.url }), /^data:image\/png;base64,/);
                const contacts = await sendTo('getContacts', {});
                assert.deepEqual(
                    contacts.map((/** @type {{ value: string }} */ c) => c.value),
                    [GROUP, ANNA.number, BEN.number],
                );
            });

            it('shows a lost connection', async () => {
                await server.stop();
                await until('disconnected', async () => (await valueOf('info.connection')) === false);
                const answer = await sendTo('send', 'x');
                assert.equal(answer.reason, 'NOT_CONNECTED');
            });
        });

        suite('with ioBroker users and smart-text2command', getHarness => {
            const SMART = 'system.adapter.smart-text2command.0';
            const OPEN = 'signal.0.open';
            const PROTECTED = 'signal.0.protected';
            const CARL = { number: '+491700000004', uuid: '00000000-0000-4000-8000-000000000004', name: 'Carl' };
            const DORA = { number: '+491700000005', uuid: '00000000-0000-4000-8000-000000000005', name: 'Dora' };
            /** @type {import('@iobroker/testing/build/tests/integration/lib/harness').TestHarness} */
            let harness;
            /** @type {MockSignalServer} */
            let server;
            /** @type {any[]} */
            const commands = [];

            const sentTexts = () => server.bodies('POST', '/v2/send').map(body => [body.recipients[0], body.message]);
            const valueOf = async (/** @type {string} */ id) => (await harness.states.getStateAsync(id))?.val;

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                server = new MockSignalServer({
                    contacts: [ANNA, BEN, CARL, DORA].map(({ number, uuid, name }) => ({ number, uuid, name })),
                });
                await server.start();
                const row = { enabled: true, receive: true, isDefault: false, systemMessages: false };
                await harness.changeAdapterConfig('signal', {
                    native: {
                        url: server.url,
                        text2command: 'smart-text2command.0',
                        allowStates: true,
                        users: [
                            { ...row, name: 'Anna', id: ANNA.number },
                            { ...row, name: 'Ben', id: BEN.number, iobrokerUser: 'system.user.guest' },
                            { ...row, name: 'Carl', id: CARL.number, iobrokerUser: 'system.user.former' },
                            { ...row, name: 'Dora', id: DORA.number, iobrokerUser: 'system.user.dora' },
                        ],
                    },
                });
                for (const [name, enabled] of Object.entries({ guest: true, former: false, dora: true })) {
                    await harness.objects.setObjectAsync(`system.user.${name}`, {
                        type: 'user',
                        common: { name, enabled, password: '' },
                        native: {},
                    });
                }
                const users = await harness.objects.getObjectAsync('system.group.user');
                assert.equal(users?.type, 'group');
                users.common.members = ['system.user.former', 'system.user.dora'];
                await harness.objects.setObjectAsync('system.group.user', users);
                const viewers = structuredClone(users);
                viewers.common.members = ['system.user.guest'];
                viewers.common.acl.state.write = false;
                await harness.objects.setObjectAsync('system.group.viewers', viewers);

                for (const id of [OPEN, PROTECTED]) {
                    await harness.objects.setObjectAsync(id, {
                        type: 'state',
                        common: { name: 'Test', type: 'number', role: 'level', read: true, write: true },
                        native: {},
                        ...(id === PROTECTED
                            ? {
                                  acl: {
                                      owner: 'system.user.admin',
                                      ownerGroup: 'system.group.administrator',
                                      object: 0x664,
                                      state: 0x664,
                                  },
                              }
                            : {}),
                    });
                    await harness.states.setStateAsync(id, { val: 1, ack: true });
                }

                // answers like smart-text2command
                await harness.states.setStateAsync(`${SMART}.alive`, { val: true, ack: true });
                harness['dbConnection'].subscribeMessage(SMART);
                harness.on('stateChange', (key, /** @type {any} */ state) => {
                    if (key !== `messagebox.${SMART}` || state.command !== 'processText') {
                        return;
                    }
                    commands.push(state);
                    const { text, clarificationId } = state.message;
                    harness['dbConnection'].pushMessage(
                        state.from,
                        /** @type {any} */ ({
                            command: state.command,
                            message: clarificationId
                                ? { status: 'success', response: `${text}: 21 °C` }
                                : { status: 'clarification', response: 'Which room?', clarification: { id: 'q1' } },
                            from: SMART,
                            callback: { ...state.callback, ack: true },
                        }),
                        () => {},
                    );
                });
                await harness.startAdapterAndWait(true);
            });

            after(async () => {
                await server.stop();
            });

            beforeEach(() => {
                server.requests.length = 0;
                commands.length = 0;
            });

            it('respects the permissions of the ioBroker user', async () => {
                /**
                 * @param {typeof ANNA} sender
                 * @param {string} command
                 * @returns {Promise<string>}
                 */
                const answerTo = async (sender, command) => {
                    const count = sentTexts().length;
                    server.emit(messageOf(sender, { message: `/state ${command}` }));
                    await until('answer', () => sentTexts().length > count);
                    return sentTexts()[count][1];
                };
                // the group of Ben may only read
                assert.equal(await answerTo(BEN, PROTECTED), '1');
                assert.equal(await valueOf('signal.0.communicate.requestIobrokerUser'), 'system.user.guest');
                const refusal = await answerTo(BEN, `${OPEN} 2`);
                assert.equal(await valueOf(OPEN), 1);

                // the group of Dora may write, but not into this state
                assert.equal(await answerTo(DORA, `${PROTECTED} 3`), refusal);
                assert.equal(await valueOf(PROTECTED), 1);
                assert.notEqual(await answerTo(DORA, `${OPEN} 3`), refusal);
                assert.equal(await valueOf(OPEN), 3);

                // Anna has the default user, who is the administrator
                assert.notEqual(await answerTo(ANNA, `${PROTECTED} 4`), refusal);
                assert.equal(await valueOf(PROTECTED), 4);
            });

            it('does nothing for a disabled ioBroker user', async () => {
                const before = await valueOf('signal.0.communicate.request');
                server.emit(messageOf(CARL, { message: `/state ${OPEN} 7` }));
                server.emit(messageOf(CARL, { message: 'light on' }));
                await until('answers', () => sentTexts().length === 2);
                assert.equal(await valueOf(OPEN), 3);
                assert.equal(await valueOf('signal.0.communicate.request'), before);
                assert.deepEqual(commands, []);
            });

            it('talks to smart-text2command and names the ioBroker user', async () => {
                server.emit(messageOf(BEN, { message: 'temperature' }));
                await until('question', () => sentTexts().length === 1);
                server.emit(messageOf(BEN, { message: 'kitchen' }));
                await until('answer', () => sentTexts().length === 2);
                assert.deepEqual(sentTexts(), [
                    [BEN.uuid, 'Which room?'],
                    [BEN.uuid, 'kitchen: 21 °C'],
                ]);
                assert.deepEqual(
                    commands.map(c => [c.message.text, c.message.clarificationId, c.user]),
                    [
                        ['temperature', undefined, 'system.user.guest'],
                        ['kitchen', 'q1', 'system.user.guest'],
                    ],
                );
                assert.equal(commands[0].message.sessionId, commands[1].message.sessionId);
            });
        });

        suite('with the server in Docker', getHarness => {
            /** @type {import('@iobroker/testing/build/tests/integration/lib/harness').TestHarness} */
            let harness;
            /** @type {MockSignalServer} */
            let server;
            /** @type {any[]} */
            const reported = [];

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                // takes the place of the container: the tests must not download the image
                await harness.states.setStateAsync('system.adapter.signal.0.plugins.docker.enabled', {
                    val: false,
                    ack: true,
                });
                server = new MockSignalServer();
                await server.start();
                await harness.changeAdapterConfig('signal', {
                    native: { dockerEnabled: true, dockerBind: '127.0.0.1', dockerPort: server.port },
                });
                // answers like the js-controller of the host, which does not run in the tests
                const instance = await harness.objects.getObjectAsync('system.adapter.signal.0');
                assert.equal(instance?.common.declareUsedResources, true);
                const host = `system.host.${instance.common.host}`;
                harness['dbConnection'].subscribeMessage(host);
                harness.on('stateChange', (key, /** @type {any} */ message) => {
                    if (key !== `messagebox.${host}` || message.command !== 'registerUsedResource') {
                        return;
                    }
                    reported.push(message.message);
                    harness['dbConnection'].pushMessage(
                        message.from,
                        /** @type {any} */ ({
                            command: message.command,
                            message: { result: 'ok', conflicts: [] },
                            from: host,
                            callback: { ...message.callback, ack: true },
                        }),
                        () => {},
                    );
                });
                await harness.startAdapterAndWait(true);
            });

            after(async () => {
                await server.stop();
            });

            it('reports the port of the container as used', async () => {
                await until('the used port', () => reported.length);
                assert.deepEqual(reported, [
                    { type: 'tcpPort', data: { port: server.port, bind: '127.0.0.1' }, instance: 'signal.0' },
                ]);
            });
        });
    },
});
