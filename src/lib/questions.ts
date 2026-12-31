/** Questions that wait for an answer (`ask`). Signal has no buttons: answers come as a vote in a poll or as a text. */
import type { Recipient } from './recipients';
import type { BackendHost, IncomingMessage } from './types';

/** The limits of a Signal poll. */
const POLL_MIN_ANSWERS = 2;
const POLL_MAX_ANSWERS = 10;
const POLL_MAX_LENGTH = 100;

export type AnswerResult =
    | {
          answer: string;
          index?: number;
          from?: string;
      }
    | {
          timeout: true;
      };

/** Where a question was sent. */
export interface AskedMessage {
    recipient: Recipient;
    /** Timestamp of the question */
    timestamp: number;
    isPoll: boolean;
}

interface PendingQuestion {
    answers: string[];
    messages: AskedMessage[];
    timer: ioBroker.Timeout | undefined;
    finish(result: AnswerResult): void;
}

/**
 * Whether the answers fit into a poll.
 *
 * @param question the question
 * @param answers the possible answers
 */
export function fitsPoll(question: string, answers: string[]): boolean {
    return (
        answers.length >= POLL_MIN_ANSWERS &&
        answers.length <= POLL_MAX_ANSWERS &&
        question.length > 0 &&
        question.length <= POLL_MAX_LENGTH &&
        new Set(answers).size === answers.length &&
        answers.every(a => a.length > 0 && a.length <= POLL_MAX_LENGTH)
    );
}

/**
 * The question as a text with numbered answers.
 *
 * @param question the question
 * @param answers the possible answers
 */
export function toNumberedText(question: string, answers: string[]): string {
    return answers.length ? `${question}\n\n${answers.map((a, i) => `${i + 1}. ${a}`).join('\n')}` : question;
}

/**
 * Finds the answer that is meant by a text: the answer itself or its number.
 *
 * @param text the received text
 * @param answers the possible answers
 * @returns the index, -1 if nothing fits
 */
export function matchAnswer(text: string, answers: string[]): number {
    const clean = (value: string): string =>
        value
            .trim()
            .replace(/[.!]+$/, '')
            .toLowerCase();
    const wanted = clean(text);
    const exact = answers.findIndex(a => clean(a) === wanted);
    if (exact !== -1) {
        return exact;
    }
    const number = /^\d{1,3}$/.test(wanted) ? parseInt(wanted, 10) : 0;
    return number >= 1 && number <= answers.length ? number - 1 : -1;
}

export class QuestionManager {
    private pending: PendingQuestion[] = [];

    /**
     * @param host the timers of the adapter
     * @param nameOf finds the name of a sender
     */
    public constructor(
        private readonly host: Pick<BackendHost, 'setTimeout' | 'clearTimeout'>,
        private readonly nameOf: (message: IncomingMessage) => string,
    ) {}

    /**
     * Waits for the first answer of one of the recipients.
     *
     * @param messages the sent questions
     * @param answers the possible answers, empty = every text is an answer
     * @param timeoutMs how long to wait
     */
    public wait(messages: AskedMessage[], answers: string[], timeoutMs: number): Promise<AnswerResult> {
        return new Promise(resolve => {
            const question: PendingQuestion = {
                answers,
                messages,
                timer: undefined,
                finish: result => {
                    this.host.clearTimeout(question.timer);
                    this.pending = this.pending.filter(q => q !== question);
                    resolve(result);
                },
            };
            question.timer = this.host.setTimeout(() => question.finish({ timeout: true }), timeoutMs);
            this.pending.push(question);
        });
    }

    /** Ends all questions, when the adapter stops. */
    public stop(): void {
        for (const question of [...this.pending]) {
            question.finish({ timeout: true });
        }
    }

    /**
     * Checks whether a message answers a question.
     *
     * @param message the received message
     * @returns true if it was an answer
     */
    public handle(message: IncomingMessage): boolean {
        if (message.vote) {
            const { poll, options } = message.vote;
            const question = this.pending.find(q => q.messages.some(m => m.isPoll && m.timestamp === poll));
            const index = options[0];
            if (!question || index === undefined || question.answers[index] === undefined) {
                return false;
            }
            question.finish({ answer: question.answers[index], index, from: this.nameOf(message) });
            return true;
        }
        if (!message.text) {
            return false;
        }
        // a reply to the question names it; otherwise the oldest question of this chat is meant
        const candidates = [
            ...this.pending.filter(q => q.messages.some(m => m.timestamp === message.quoted)),
            ...this.pending.filter(q => q.messages.some(m => this.isFrom(message, m.recipient))),
        ];
        for (const question of candidates) {
            if (!question.answers.length) {
                question.finish({ answer: message.text, from: this.nameOf(message) });
                return true;
            }
            const index = matchAnswer(message.text, question.answers);
            if (index !== -1) {
                question.finish({ answer: question.answers[index], index, from: this.nameOf(message) });
                return true;
            }
        }
        return false;
    }

    private isFrom(message: IncomingMessage, recipient: Recipient): boolean {
        if (message.isGroup || recipient.kind === 'group') {
            return recipient.id === message.chatId;
        }
        return [message.chatId, message.sender.uuid, message.sender.number].some(
            id => !!id && recipient.ids.includes(id),
        );
    }
}
