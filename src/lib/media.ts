/** Reads the files of a message from everywhere ioBroker can store them. */
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';

import { errorText, SignalError } from './errors';
import type { OutgoingFile } from './types';

/** The limit of Signal for one attachment. */
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = 30_000;
/** A state can contain the URI of a file; more levels are a loop */
const MAX_DEPTH = 5;

const MIME_TYPES: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.zip': 'application/zip',
};

const DEFAULT_TYPE = 'application/octet-stream';

/** The functions of the adapter that are needed to read files. */
export interface MediaHost {
    /** Whether files on the disk of the host may be sent */
    allowLocalFiles: boolean;
    readFileAsync(adapter: string, path: string): Promise<{ file: string | Buffer | null; mimeType?: string }>;
    getForeignStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
}

/**
 * The MIME type that belongs to the extension of a file.
 *
 * @param name file name or path
 */
export function mimeTypeOf(name: string): string {
    return MIME_TYPES[extname(name).toLowerCase()] || DEFAULT_TYPE;
}

/**
 * The extension for a MIME type, with the dot; empty if unknown.
 *
 * @param contentType the MIME type
 */
export function extensionOf(contentType: string): string {
    const type = contentType.split(';')[0].trim().toLowerCase();
    return Object.entries(MIME_TYPES).find(([, mime]) => mime === type)?.[0] ?? '';
}

/**
 * Whether a text as a whole is a file and not something to read. URLs and paths are not treated as files here,
 * because sending a link is common.
 *
 * @param text the text of a message
 */
export function isFileText(text: string): boolean {
    return /^(iobfile:\/\/|data:[\w.+-]+\/[\w.+-]+;(?:[^,]*;)?base64,)\S+$/i.test(text.trim());
}

function toFile(content: Buffer, contentType: string, fileName?: string): OutgoingFile {
    if (!content.length) {
        throw new SignalError('BAD_REQUEST', `The file ${fileName || ''} is empty`);
    }
    if (content.length > MAX_FILE_SIZE) {
        throw new SignalError('BAD_REQUEST', `The file ${fileName || ''} is larger than 100 MB`);
    }
    return { data: content.toString('base64'), contentType, ...(fileName ? { fileName } : {}) };
}

function fromDataUrl(url: string, fileName?: string): OutgoingFile {
    const match = url.trim().match(/^data:([\w.+-]+\/[\w.+-]+)?((?:;[^;,]+)*?);base64,(.+)$/is);
    if (!match) {
        throw new SignalError('BAD_REQUEST', 'Invalid data URL: only base64 is supported');
    }
    const name = fileName || match[2]?.match(/;filename=([^;]+)/i)?.[1];
    return toFile(Buffer.from(match[3], 'base64'), match[1] || DEFAULT_TYPE, name);
}

async function fromUrl(url: string, fileName?: string): Promise<OutgoingFile> {
    let response: Response;
    let content: Buffer;
    try {
        response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
        if (Number(response.headers.get('content-length')) > MAX_FILE_SIZE) {
            await response.body?.cancel();
            throw new Error('larger than 100 MB');
        }
        content = Buffer.from(await response.arrayBuffer());
    } catch (error) {
        const cause = (error as { cause?: unknown }).cause;
        // the URL of a camera often contains a password
        throw new SignalError('BAD_REQUEST', `Cannot download the file: ${errorText(cause || error)}`);
    }
    if (!response.ok) {
        throw new SignalError('BAD_REQUEST', `Cannot download the file: HTTP status ${response.status}`);
    }
    const name = fileName || decodeURIComponent(basename(new URL(url).pathname));
    const type = response.headers.get('content-type')?.split(';')[0].trim() || mimeTypeOf(name);
    return toFile(content, type, name || undefined);
}

async function fromText(
    text: string,
    host: MediaHost,
    contentType: string | undefined,
    fileName: string | undefined,
    depth: number,
): Promise<OutgoingFile> {
    const value = text.trim();
    if (/^data:/i.test(value)) {
        return fromDataUrl(value, fileName);
    }
    if (/^https?:\/\//i.test(value)) {
        return fromUrl(value, fileName);
    }
    const uri = value.match(/^iobfile:\/\/([^/]+)\/(.+)$/i);
    if (uri) {
        const name = fileName || basename(uri[2]);
        try {
            const { file, mimeType } = await host.readFileAsync(uri[1], uri[2]);
            if (file === null) {
                throw new Error('the file does not exist');
            }
            return toFile(Buffer.isBuffer(file) ? file : Buffer.from(file), mimeType || mimeTypeOf(name), name);
        } catch (error) {
            throw error instanceof SignalError
                ? error
                : new SignalError('NOT_FOUND', `Cannot read ${value}: ${errorText(error)}`);
        }
    }
    const state = value.match(/^iobstate:\/\/(.+)$/i);
    if (state) {
        const content = (await host.getForeignStateAsync(state[1]))?.val;
        if (typeof content !== 'string' || !content || depth >= MAX_DEPTH) {
            throw new SignalError('NOT_FOUND', `The state ${state[1]} does not contain a file`);
        }
        return fromText(content, host, contentType, fileName, depth + 1);
    }
    // base64 of a JPEG starts with "/9j/", so with a content type it is not a path
    if (isAbsolute(value) && depth === 0 && !contentType) {
        if (!host.allowLocalFiles) {
            throw new SignalError('NOT_ALLOWED', 'Sending files from the disk of the host is disabled in the settings');
        }
        try {
            if ((await stat(value)).size > MAX_FILE_SIZE) {
                throw new Error('larger than 100 MB');
            }
            const name = fileName || basename(value);
            return toFile(await readFile(value), mimeTypeOf(name), name);
        } catch (error) {
            throw new SignalError('NOT_FOUND', `Cannot read ${value.slice(0, 200)}: ${errorText(error)}`);
        }
    }
    if (/^[A-Za-z0-9+/=\r\n]{4,}$/.test(value)) {
        if (!contentType) {
            throw new SignalError('BAD_REQUEST', 'A file as base64 needs a contentType');
        }
        return toFile(Buffer.from(value, 'base64'), contentType, fileName);
    }
    throw new SignalError(
        'BAD_REQUEST',
        'A file must be a data URL, base64 with contentType, iobfile://, iobstate://, http(s):// or an absolute path',
    );
}

/**
 * Reads one file of a message.
 *
 * @param input a data URL, a URI, a path, `{data, contentType, fileName?}` as answered by `camera.snapshot`, or a Buffer
 * @param host the adapter
 * @param defaults type and name, if the input has none
 * @param defaults.contentType the MIME type
 * @param defaults.fileName the name shown to the recipient
 */
export async function readMedia(
    input: unknown,
    host: MediaHost,
    defaults: { contentType?: string; fileName?: string } = {},
): Promise<OutgoingFile> {
    if (typeof input === 'string') {
        return fromText(input, host, defaults.contentType, defaults.fileName, 0);
    }
    if (Buffer.isBuffer(input)) {
        return toFile(input, defaults.contentType || mimeTypeOf(defaults.fileName || ''), defaults.fileName);
    }
    if (input && typeof input === 'object') {
        const object = input as { type?: unknown; data?: unknown; contentType?: unknown; fileName?: unknown };
        const contentType = typeof object.contentType === 'string' ? object.contentType : defaults.contentType;
        const fileName = typeof object.fileName === 'string' ? object.fileName : defaults.fileName;
        if (object.type === 'Buffer' && Array.isArray(object.data)) {
            // a Buffer after its way over the message bus
            return toFile(Buffer.from(object.data as number[]), contentType || mimeTypeOf(fileName || ''), fileName);
        }
        if (typeof object.data === 'string') {
            return fromText(object.data, host, contentType, fileName, 0);
        }
    }
    throw new SignalError('BAD_REQUEST', 'Unknown type of file');
}
