/** Codes of the shared command catalog, see docs/en/dev/sharedcommands.md of ioBroker.docs. */
export type ErrorReason =
    | 'NOT_CONNECTED'
    | 'NOT_FOUND'
    | 'AMBIGUOUS'
    | 'NOT_SUPPORTED'
    | 'NOT_ALLOWED'
    | 'BAD_REQUEST'
    | 'TIMEOUT'
    | 'SEND_FAILED';

/** The failed answer of a `sendTo` command. */
export interface CatalogError {
    error: string;
    reason: ErrorReason;
    candidates?: string[];
}

/** An error whose reason is told to the caller of a `sendTo` command. */
export class SignalError extends Error {
    /**
     * @param reason the code for programs
     * @param message the text for humans
     * @param candidates the possible names, for NOT_FOUND and AMBIGUOUS
     */
    public constructor(
        public readonly reason: ErrorReason,
        message: string,
        public readonly candidates?: string[],
    ) {
        super(message);
        this.name = 'SignalError';
    }
}

/**
 * The text of anything that was thrown.
 *
 * @param error the caught value
 */
export function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Converts a caught value to the answer of a `sendTo` command.
 *
 * @param error the caught value
 */
export function toCatalogError(error: unknown): CatalogError {
    if (error instanceof SignalError) {
        return {
            error: error.message,
            reason: error.reason,
            ...(error.candidates?.length ? { candidates: error.candidates } : {}),
        };
    }
    return { error: errorText(error), reason: 'SEND_FAILED' };
}
