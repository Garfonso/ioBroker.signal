import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SignalError } from './errors';
import { extensionOf, isFileText, readMedia, type MediaHost } from './media';

const PNG = Buffer.from('picture');
const BASE64 = PNG.toString('base64');

function host(options: Partial<MediaHost> = {}): MediaHost {
    return {
        allowLocalFiles: false,
        readFileAsync: (adapter, path) =>
            adapter === 'cam.0' && path === 'a/b.png'
                ? Promise.resolve({ file: PNG, mimeType: 'image/png' })
                : Promise.reject(new Error('Not exists')),
        getForeignStateAsync: id =>
            Promise.resolve(
                id === 'cam.0.last' ? ({ val: 'iobfile://cam.0/a/b.png' } as unknown as ioBroker.State) : null,
            ),
        ...options,
    };
}

function hasReason(reason: string): (error: SignalError) => boolean {
    return error => error.reason === reason;
}

describe('readMedia', () => {
    const expected = { data: BASE64, contentType: 'image/png', fileName: 'b.png' };

    it('reads data URLs', async () => {
        assert.deepEqual(await readMedia(`data:image/png;base64,${BASE64}`, host()), {
            data: BASE64,
            contentType: 'image/png',
        });
        assert.deepEqual(await readMedia(`data:image/png;filename=b.png;base64,${BASE64}`, host()), expected);
        await assert.rejects(readMedia('data:text/plain,hello', host()), hasReason('BAD_REQUEST'));
    });

    it('reads the answer of a camera adapter and a Buffer after the message bus', async () => {
        assert.deepEqual(
            await readMedia({ data: BASE64, contentType: 'image/png', fileName: 'b.png' }, host()),
            expected,
        );
        const buffer: unknown = JSON.parse(JSON.stringify(PNG));
        assert.deepEqual(await readMedia(buffer, host(), { fileName: 'b.png' }), expected);
    });

    it('reads the ioBroker storage, also through a state', async () => {
        assert.deepEqual(await readMedia('iobfile://cam.0/a/b.png', host()), expected);
        assert.deepEqual(await readMedia('iobstate://cam.0.last', host()), expected);
        await assert.rejects(readMedia('iobfile://cam.0/x.png', host()), hasReason('NOT_FOUND'));
        await assert.rejects(readMedia('iobstate://x', host()), hasReason('NOT_FOUND'));
    });

    it('does not end up in a loop', async () => {
        const loop = host({
            getForeignStateAsync: () => Promise.resolve({ val: 'iobstate://x' } as unknown as ioBroker.State),
        });
        await assert.rejects(readMedia('iobstate://x', loop), hasReason('NOT_FOUND'));
    });

    it('downloads and hides the URL in errors', async () => {
        const server = createServer((req, res) => {
            res.writeHead(req.url === '/b.png' ? 200 : 404, { 'Content-Type': 'image/png' });
            res.end(PNG);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            assert.deepEqual(await readMedia(`${url}/b.png`, host()), expected);
            await assert.rejects(
                readMedia(`${url}/x.png?password=secret`, host()),
                (error: Error) => /404/.test(error.message) && !error.message.includes('secret'),
            );
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    it('reads local files only if it is allowed', async () => {
        const folder = await mkdtemp(join(tmpdir(), 'signal-'));
        const file = join(folder, 'b.png');
        await writeFile(file, PNG);
        try {
            await assert.rejects(readMedia(file, host()), hasReason('NOT_ALLOWED'));
            assert.deepEqual(await readMedia(file, host({ allowLocalFiles: true })), expected);
            // not through the value of a state that anybody could write
            const state = host({
                allowLocalFiles: true,
                getForeignStateAsync: () => Promise.resolve({ val: file } as unknown as ioBroker.State),
            });
            await assert.rejects(readMedia('iobstate://x', state), hasReason('BAD_REQUEST'));
        } finally {
            await rm(folder, { recursive: true });
        }
    });

    it('takes base64 only with a type', async () => {
        assert.equal((await readMedia('/9j/4AAQ', host(), { contentType: 'image/jpeg' })).data, '/9j/4AAQ');
        await assert.rejects(readMedia(BASE64, host()), hasReason('BAD_REQUEST'));
        await assert.rejects(readMedia(42, host()), hasReason('BAD_REQUEST'));
        await assert.rejects(readMedia({ data: '', contentType: 'image/png' }, host()), hasReason('BAD_REQUEST'));
    });
});

describe('isFileText', () => {
    it('does not take links and normal texts for files', () => {
        assert.equal(isFileText('iobfile://cam.0/a.png'), true);
        assert.equal(isFileText(`data:image/png;base64,${BASE64}`), true);
        assert.equal(isFileText('https://example.org/a.png'), false);
        assert.equal(isFileText('see iobfile://cam.0/a.png'), false);
        assert.equal(isFileText('/state x'), false);
    });

    it('knows the extensions', () => {
        assert.equal(extensionOf('audio/mp4; codecs=aac'), '.m4a');
        assert.equal(extensionOf('x/y'), '');
    });
});
