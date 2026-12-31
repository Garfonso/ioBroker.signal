/**
 * The adapter smart-text2command understands commands with a trained language model and asks back when the room, the
 * device or the value is unclear. Its interface (`documentation/SENDTO_API.md` of the adapter) differs from
 * text2command: `processText` instead of `send`, and the answer to a question needs the ID of the question.
 */
import { createHash, randomUUID } from 'node:crypto';

/** How long smart-text2command keeps a question open */
const QUESTION_TIMEOUT = 5 * 60_000;
/** Longer texts are rejected */
const MAX_LENGTH = 1000;
const ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;

/** What smart-text2command answers; a wrong request is answered with `error` only */
interface CommandResult {
    status?: 'success' | 'clarification' | 'cancelled' | 'rejected' | 'error';
    response?: string;
    errorCode?: string;
    clarification?: { id?: string };
    error?: string;
}

export interface SmartAnswer {
    /** The text for the user, can be empty */
    text: string;
    /** False if it did not understand the text: nothing was executed, so somebody else may try it */
    handled: boolean;
}

/** Sends a message to the instance and waits for the answer */
export type SendCommand = (command: string, message: object) => Promise<unknown>;

/**
 * Whether the selected instance is a smart-text2command and not a text2command.
 *
 * @param instance the instance of the settings
 */
export function isSmartText2command(instance: string): boolean {
    return /^(?:system\.adapter\.)?smart-text2command\.\d+$/.test(instance);
}

/**
 * The ID of a conversation. IDs of groups contain characters that are not allowed.
 *
 * @param conversation chat and sender
 */
function toSessionId(conversation: string): string {
    return `signal-${createHash('sha256').update(conversation).digest('hex').slice(0, 32)}`;
}

export class SmartText2command {
    /** The open question of every conversation */
    private readonly questions = new Map<string, { id: string; until: number }>();
    /** It only knows some languages, others are not sent again */
    private languageRefused = false;

    /**
     * @param language the language of ioBroker
     */
    public constructor(private readonly language: string) {}

    /**
     * Executes a command, or answers the question that is open in this conversation.
     *
     * @param conversation chat and sender: in a group everybody has an own conversation
     * @param text the text of the user
     * @param send sends the message to the instance
     */
    public async process(conversation: string, text: string, send: SendCommand): Promise<SmartAnswer> {
        const question = this.questions.get(conversation);
        this.questions.delete(conversation);
        if (question && question.until > Date.now()) {
            const result = await this.send(conversation, text, send, question.id);
            // not an answer to the question: most likely a new command
            if (result.errorCode !== 'INVALID_SELECTION' && result.errorCode !== 'CLARIFICATION_EXPIRED') {
                return this.evaluate(conversation, result);
            }
        }
        return this.evaluate(conversation, await this.send(conversation, text, send));
    }

    private async send(
        conversation: string,
        text: string,
        send: SendCommand,
        clarificationId?: string,
    ): Promise<CommandResult> {
        const request = {
            // a known ID would be answered with the stored result
            requestId: randomUUID(),
            sessionId: toSessionId(conversation),
            text: text.slice(0, MAX_LENGTH),
            mode: 'execute',
            ...(clarificationId ? { clarificationId } : {}),
            ...(this.languageRefused || !this.language ? {} : { language: this.language }),
        };
        const result = ((await send('processText', request)) ?? {}) as CommandResult;
        if (!this.languageRefused && /unsupported language/i.test(result.error ?? '')) {
            // then it uses the language of its settings
            this.languageRefused = true;
            return this.send(conversation, text, send, clarificationId);
        }
        return result;
    }

    private evaluate(conversation: string, result: CommandResult): SmartAnswer {
        if (!result.status) {
            throw new Error(result.error || 'unexpected answer');
        }
        const id = result.clarification?.id;
        if (result.status === 'clarification' && id && ID_RE.test(id)) {
            this.questions.set(conversation, { id, until: Date.now() + QUESTION_TIMEOUT });
        }
        return { text: (result.response ?? '').trim(), handled: result.status !== 'rejected' };
    }
}
