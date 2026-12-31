/** Converts the envelopes of signal-cli to {@link IncomingMessage}. */
import type { IncomingAttachment, IncomingMessage, SignalAccount } from './types';

interface RawAttachment {
    id?: string;
    contentType?: string;
    filename?: string | null;
    size?: number;
    isVoiceNote?: boolean;
    caption?: string | null;
}

interface RawDataMessage {
    timestamp?: number;
    message?: string | null;
    attachments?: RawAttachment[];
    groupInfo?: { groupId?: string; groupName?: string; type?: string };
    quote?: { id?: number };
    pollVote?: { targetSentTimestamp?: number; optionIndexes?: number[] };
    reaction?: unknown;
    remoteDelete?: unknown;
    /** Only in messages that were sent from another device of the account */
    destination?: string | null;
    destinationNumber?: string | null;
    destinationUuid?: string | null;
}

interface RawEnvelope {
    source?: string;
    sourceNumber?: string | null;
    sourceUuid?: string | null;
    sourceName?: string | null;
    timestamp?: number;
    serverReceivedTimestamp?: number;
    dataMessage?: RawDataMessage;
    syncMessage?: { sentMessage?: RawDataMessage };
}

/**
 * The ID a group has in signal-cli-rest-api: signal-cli's ID, encoded once more.
 *
 * @param internalId the ID as it comes in the envelope
 */
export function toGroupId(internalId: string): string {
    return `group.${Buffer.from(internalId, 'utf8').toString('base64')}`;
}

/**
 * Whether one of the values is the number or the UUID of the account.
 *
 * @param account the own account
 * @param ids the values to compare
 */
function isOwn(account: SignalAccount, ...ids: (string | null | undefined)[]): boolean {
    return ids.some(id => !!id && (id === account.number || id === account.uuid));
}

function toAttachments(list: RawAttachment[] | undefined): IncomingAttachment[] {
    return (list ?? [])
        .filter(a => !!a.id)
        .map(a => ({
            id: a.id!,
            contentType: a.contentType || 'application/octet-stream',
            ...(a.filename ? { fileName: a.filename } : {}),
            ...(a.size ? { size: a.size } : {}),
            isVoiceNote: !!a.isVoiceNote,
            ...(a.caption ? { caption: a.caption } : {}),
        }));
}

/**
 * Reads a received event.
 *
 * Returns null for everything that is not a new message: receipts, typing indicators, calls, stories, reactions,
 * edits (a corrected text must not run a command twice) and messages the owner wrote to other people.
 *
 * @param raw the event as sent by the server
 * @param account the own account, to recognise "Note to Self"
 */
export function parseEnvelope(raw: unknown, account: SignalAccount): IncomingMessage | null {
    const envelope = (raw as { envelope?: RawEnvelope } | null)?.envelope;
    if (!envelope) {
        return null;
    }
    const sent = envelope.syncMessage?.sentMessage;
    const data = envelope.dataMessage ?? sent;
    if (!data || data.reaction || data.remoteDelete) {
        return null;
    }

    const fromSelf = !!sent || isOwn(account, envelope.sourceUuid, envelope.sourceNumber, envelope.source);
    const groupId = data.groupInfo?.groupId;
    if (sent && !groupId && !isOwn(account, sent.destinationUuid, sent.destinationNumber, sent.destination)) {
        // a private message of the owner to somebody else
        return null;
    }

    const text = (data.message ?? '').trim();
    const attachments = toAttachments(data.attachments);
    const vote = data.pollVote?.targetSentTimestamp
        ? { poll: data.pollVote.targetSentTimestamp, options: data.pollVote.optionIndexes ?? [] }
        : undefined;
    if (!text && !attachments.length && !vote) {
        // e.g. a changed group or expiration time
        return null;
    }

    const number = envelope.sourceNumber || (envelope.source?.startsWith('+') ? envelope.source : undefined);
    const uuid = envelope.sourceUuid || (envelope.source?.startsWith('+') ? undefined : envelope.source);
    const timestamp = data.timestamp ?? envelope.timestamp ?? Date.now();
    return {
        timestamp,
        receivedAt: envelope.serverReceivedTimestamp || timestamp,
        sender: {
            ...(uuid ? { uuid } : {}),
            ...(number ? { number } : {}),
            ...(envelope.sourceName ? { name: envelope.sourceName } : {}),
        },
        chatId: groupId
            ? toGroupId(groupId)
            : fromSelf
              ? account.number || account.uuid
              : uuid || number || envelope.source || '',
        isGroup: !!groupId,
        ...(data.groupInfo?.groupName ? { groupName: data.groupInfo.groupName } : {}),
        fromSelf,
        text,
        attachments,
        ...(vote ? { vote } : {}),
        ...(data.quote?.id ? { quoted: data.quote.id } : {}),
    };
}
