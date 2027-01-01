'use strict';

const http = require('node:http');
const { WebSocketServer } = require('ws');

/**
 * A small signal-cli-rest-api for the tests. It records all requests and can send events to the connected clients.
 */
class MockSignalServer {
    /**
     * @param {{ mode?: string; accounts?: (string | { number: string; aci: string })[]; contacts?: object[]; groups?: object[]; polls?: boolean }} [options]
     */
    constructor(options = {}) {
        this.mode = options.mode || 'json-rpc';
        this.url = '';
        this.port = 0;
        this.receivePath = '';
        /** @type {(string | { number: string; aci: string })[]} */
        this.accounts = options.accounts || [{ number: '+491700000001', aci: '00000000-0000-4000-8000-000000000001' }];
        this.contacts = options.contacts || [];
        this.groups = options.groups || [];
        this.polls = options.polls !== false;
        /** @type {Record<string, Buffer>} */
        this.attachments = {};
        /** @type {{ method?: string; path: string; query?: string; body: any }[]} */
        this.requests = [];
        /** @type {object[]} */
        this.pending = [];
        this.timestamp = 1700000000000;
        /** @type {string[]} */
        this.failRecipients = [];
        this.server = http.createServer((req, res) => void this.handle(req, res));
        this.wss = new WebSocketServer({ noServer: true });
        this.server.on('upgrade', (req, socket, head) => {
            this.receivePath = decodeURIComponent(req.url || '');
            this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws));
        });
    }

    async start() {
        await new Promise(resolve => this.server.listen(0, '127.0.0.1', () => resolve(undefined)));
        const address = /** @type {import('node:net').AddressInfo} */ (this.server.address());
        this.port = address.port;
        this.url = `http://127.0.0.1:${address.port}`;
    }

    async stop() {
        this.dropClients();
        this.server.closeAllConnections();
        await new Promise(resolve => this.server.close(resolve));
    }

    dropClients() {
        this.wss.clients.forEach(client => client.terminate());
    }

    /**
     * Sends an event to the clients, or keeps it for the next request in the normal mode
     *
     * @param {object} event
     */
    emit(event) {
        if (this.mode === 'json-rpc') {
            this.wss.clients.forEach(client => client.send(JSON.stringify(event)));
        } else {
            this.pending.push(event);
        }
    }

    /**
     * All bodies that were sent to a path
     *
     * @param {string} method
     * @param {string} prefix
     */
    bodies(method, prefix) {
        return this.requests.filter(r => r.method === method && r.path.startsWith(prefix)).map(r => r.body);
    }

    /**
     * @param {http.IncomingMessage} req
     * @param {http.ServerResponse} res
     */
    async handle(req, res) {
        let text = '';
        for await (const chunk of req) {
            text += chunk;
        }
        const path = decodeURIComponent((req.url || '').split('?')[0]);
        const body = text ? JSON.parse(text) : undefined;
        this.requests.push({ method: req.method, path, query: (req.url || '').split('?')[1], body });
        const json = (/** @type {number} */ status, /** @type {unknown} */ value = undefined) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(value === undefined ? '' : JSON.stringify(value));
        };

        if (path === '/v1/about') {
            return json(200, { versions: ['v1', 'v2'], build: 2, mode: this.mode, version: '0.102' });
        }
        if (path === '/v1/accounts') {
            return json(200, this.accounts);
        }
        if (path.startsWith('/v1/contacts/')) {
            return json(200, this.contacts);
        }
        if (path.startsWith('/v1/groups/')) {
            return json(200, this.groups);
        }
        if (path === '/v1/qrcodelink') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(Buffer.from('PNG'));
        }
        if (path === '/v2/send') {
            if (this.failRecipients.includes(body.recipients[0])) {
                return json(400, { error: 'Unregistered user' });
            }
            return json(201, [{ timestamp: `${++this.timestamp}` }]);
        }
        if (path.startsWith('/v1/polls/') && this.polls) {
            return req.method === 'POST' ? json(201, { timestamp: `${++this.timestamp}` }) : json(204);
        }
        if (path.startsWith('/v1/remote-delete/')) {
            return json(201, { timestamp: `${++this.timestamp}` });
        }
        if (path.startsWith('/v1/typing-indicator/') || path.startsWith('/v1/receipts/')) {
            return json(204);
        }
        if (path.startsWith('/v1/receive/')) {
            return json(200, this.pending.splice(0));
        }
        if (path.startsWith('/v1/attachments/')) {
            const content = this.attachments[path.substring('/v1/attachments/'.length)];
            if (content) {
                res.writeHead(200);
                return res.end(content);
            }
        }
        res.writeHead(404);
        res.end('404 page not found');
    }
}

module.exports = { MockSignalServer };
