// This file extends the AdapterConfig type from "@iobroker/types"

import type { UserConfig } from './types';

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            /** URL of signal-cli-rest-api */
            url: string;
            /** Phone number or UUID of the own account, empty = the only one of the server */
            account: string;
            /** Seconds, only used if the server is not in the json-rpc mode */
            pollInterval: number;
            users: UserConfig[];
            /** Users who send "/password <phrase>" are accepted, empty = disabled */
            password: string;
            noteToSelf: boolean;
            exposeContacts: boolean;
            textMode: 'normal' | 'styled';
            usePolls: boolean;
            answerTimeoutSec: number;
            maxMessageAgeSec: number;
            sendReadReceipts: boolean;
            storeRawRequest: boolean;
            allowStates: boolean;
            allowLocalFiles: boolean;
            saveFiles: boolean;
            deleteFilesAfterDays: number;
            text2command: string;
            assistantInstance: string;
            assistantMedia: boolean;
            speechToText: string;
            speechToTextEcho: boolean;
        }
    }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
