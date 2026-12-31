/**
 * The answer of `help`: what the instance answers, written for AI agents and script authors.
 * Keep it in sync with `processMessage` in main.ts.
 */

/** The commands the adapter answers; `write` = it has an effect; `standard` = it follows the shared catalog */
export const COMMANDS: { command: string; write: boolean; standard?: string }[] = [
    { command: 'help', write: false },
    { command: 'send', write: true, standard: 'message.send' },
    { command: 'ask', write: true, standard: 'message.ask' },
    { command: 'getRecipients', write: false, standard: 'message.getRecipients' },
    { command: 'edit', write: true, standard: 'message.edit' },
    { command: 'delete', write: true, standard: 'message.delete' },
    { command: 'sendNotification', write: true },
    { command: 'getHealth', write: false },
    { command: 'testConnection', write: false },
    { command: 'getAccounts', write: false },
    { command: 'getContacts', write: false },
    { command: 'getQrCode', write: true },
    { command: 'removeLogins', write: true },
];

export const HELP = `ioBroker.signal: sends and receives messages of the Signal messenger through a signal-cli-rest-api server. An agent
can send texts, pictures and files to users and groups, ask questions and wait for the answer, and change or delete
messages it sent. Received messages go to the state communicate.request, to text2command, smart-text2command or an assistant.

Commands (sendTo signal.0):
- send {text?, recipient?, title?, file?, files?, textMode?, quote?, viewOnce?} or just a text: sends a message.
  text or a file is required. recipient: a name or id from getRecipients, a phone number (+49...), a UUID, a Signal
  username (name.01) or a group id (group....); several as an array or separated by "," or ";". Default: the
  recipients marked as default in the settings, otherwise every user of the settings.
  title: first line of the message. file / files: a data URL, {data: <base64>, contentType, fileName?}, base64
  with the parameter contentType, iobfile://<adapter.0>/<path>, iobstate://<state id> or an http(s) URL; an absolute
  path of the host only if the settings allow it; fileName: name of the file. A text that is an iobfile:// path or a
  data URL is sent as a file. textMode: "styled" formats *italic*, **bold**, ~strikethrough~, ||spoiler|| and
  \`monospace\`, "normal" does not (default: the settings). quote {timestamp, author, text}: replies to a message.
  viewOnce (boolean): a picture that can be opened only once.
  Answer {ok: true, sent: <number of recipients>, id, failed?: [{recipient, error}]}.
- ask {text, answers?, recipient?, timeoutSec?}: sends a question and waits for the first answer. answers: array of
  texts; 2 to 10 short ones are shown as a poll, otherwise as a numbered list. Without answers every text is an
  answer. timeoutSec: default from the settings (60). The sendTo of the caller must wait longer than that.
  Answer {answer, index? (0-based), from} or {timeout: true}.
- getRecipients {}: answer {recipients: [{id, name, kind: "user" | "group", default?: true}]}.
- edit {id, text, recipient?}: replaces the text of a sent message; id from the answer of send. Answer {ok: true, id}.
- delete {id, recipient?}: deletes a sent message for everyone. Answer {ok: true}.
- sendNotification: for the notification-manager (goes to the recipients of system messages); answer {sent}.
- help {}: this text; answer {help, commands}.
- getHealth: for the system health of admin.
- testConnection, getAccounts, getContacts, getQrCode, removeLogins: for the settings, not for agents.
Every failed command answers {error, reason, candidates?}; reason: NOT_CONNECTED, NOT_FOUND, AMBIGUOUS, NOT_SUPPORTED,
NOT_ALLOWED, BAD_REQUEST or SEND_FAILED. send, ask, getRecipients, edit and delete follow the shared catalog of sendTo
commands (message.*) and are also available under the names message.send, message.ask and so on.

States (signal.0.communicate.*): request (the last accepted message as "[name]text"), requestChatId (where an answer
goes to: a group id or the id of the sender), requestUserId, requestMessageId, requestIobrokerUser (the ioBroker user
whose permissions apply to the message), requestVoiceText, pathFile (the last
received file as iobfile:// path), groups (JSON: group id -> {name, members}), users (JSON: users who logged in with
the password). Writing with ack false sends: response (a text to the default recipients, or "@name text"),
responseJson (JSON like the message of send), requestResponse (a text into the chat of the last request).

How to talk to the user:
- Ask to whom before sending, unless the user named the recipient or there is only one. Take the names from
  getRecipients, never guess a phone number. On AMBIGUOUS or NOT_FOUND show the candidates and ask.
- Send to other people or into groups, and delete messages, only on the explicit request of the user.
- Name users and groups by their names, not by ids or phone numbers.
- Tell the user to whom the message went.`;
