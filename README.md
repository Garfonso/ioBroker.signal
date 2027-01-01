![Logo](admin/signal.png)

# ioBroker.signal

[![NPM version](https://img.shields.io/npm/v/iobroker.signal.svg)](https://www.npmjs.com/package/iobroker.signal)
[![Downloads](https://img.shields.io/npm/dm/iobroker.signal.svg)](https://www.npmjs.com/package/iobroker.signal)
![Number of Installations](https://iobroker.live/badges/signal-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/signal-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.signal.png?downloads=true)](https://nodei.co/npm/iobroker.signal/)

**Tests:** ![Test and Release](https://github.com/Garfonso/ioBroker.signal/workflows/Test%20and%20Release/badge.svg)

## Signal Messenger adapter for ioBroker

Sends and receives messages of the [Signal](https://signal.org) messenger. The adapter works like the Telegram adapter: scripts send texts, pictures and files, users control ioBroker from the chat, and questions wait for an answer.

Signal has no official interface for bots. The adapter therefore talks to [signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api), a server that runs in your own network. The adapter can start it in Docker, or you run it yourself. It uses [signal-cli](https://github.com/AsamK/signal-cli).

**Disclaimer:** This is an unofficial community project. It is not affiliated with, endorsed by or supported by Signal Messenger LLC or the Signal Technology Foundation. "Signal" is a trademark of its owner and is only used to describe what the adapter connects to.

## Features

- Texts (optionally formatted), pictures, voice messages and other files to users and groups
- Questions as a Signal poll or as a numbered list, with the answer returned to the script
- Editing and deleting sent messages, replies, pictures that can be opened only once
- Received messages in states, forwarded to text2command, smart-text2command or the ioBroker assistant
- Every Signal user can have the permissions of an ioBroker user
- Voice messages through a speech recognition instance
- Messages of the notification-manager
- The shared `message.*` commands for assistants and AI agents

## Setup

### 1. Start the server

> **Security:** The server has no login. Everybody who can reach its port can read and send messages in your name. Never forward the port to the internet, and limit it to the ioBroker host if other people use your network.

There are two ways:

#### Let the adapter run it

If Docker is installed on the host of the instance, enable *Run the server in Docker* in the settings and save. The adapter downloads the image (about 600 MB), starts the container and connects to it. It uses [`@iobroker/plugin-docker`](https://github.com/ioBroker/plugin-docker), like other adapters that bring their own container.

- *Address of the server*: with `127.0.0.1` only programs on the same host can reach the server. If ioBroker itself runs in a Docker container, `127.0.0.1` is usually the wrong address: select the one of the host.
- *Port of the server*: with js-controller 8 or newer, admin shows this port as used by the instance.
- *Update the server automatically*: looks for a new version at every start of the instance. Signal rejects old clients after about three months, so restart the instance once a month.
- The keys of your account are in the Docker volume `iob_signal_0_data` (`0` is the number of the instance). The volume is marked for the backup of ioBroker, so treat these backups like a password.

#### Run it yourself

Example for `docker-compose.yml`:

```yaml
services:
  signal-cli-rest-api:
    image: bbernhard/signal-cli-rest-api:latest
    restart: unless-stopped
    environment:
      - MODE=json-rpc
      - JSON_RPC_RECEIVE_MODE=manual
    ports:
      - "8080:8080" # "127.0.0.1:8080:8080" if ioBroker runs on the same host
    volumes:
      - "./signal-cli-config:/home/.local/share/signal-cli"
```

- `MODE=json-rpc` delivers messages immediately. The modes `normal` and `native` also work, but then the adapter has to poll.
- `JSON_RPC_RECEIVE_MODE=manual` keeps messages at Signal while the adapter is not running. Without it they are lost.
- Do not set `AUTO_RECEIVE_SCHEDULE`: it takes messages away from the adapter.
- Update the container regularly, at least every two months. Signal rejects old clients after some time.

The folder `signal-cli-config` contains the keys of your account.

### 2. Connect an account

Enter the URL of the server in the settings of the adapter (not needed for the container of the adapter), save, and press *Test connection*. There are two ways to get an account:

- **Link your own account:** Press *Show QR code* and scan it on your phone under *Settings > Linked devices*. ioBroker then writes in your name, and you control it in the chat "Note to Self". The server receives **all** your private messages; the adapter ignores everything that does not come from a user or group in its settings.
- **Use a separate phone number (recommended if several people use it):** Register the number with the server as described in the [documentation of signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api/blob/master/doc/EXAMPLES.md). ioBroker is then a contact of its own, and you get a notification for its messages.

With a linked account ioBroker writes to you as yourself. Test whether your phone notifies you about such messages before you rely on them for alarms; a separate number is the safer choice.

### 3. Add users

Only users and groups in the table *Users* can control ioBroker. Everybody else is ignored without an answer, because your friends do not need to know about ioBroker.

| Column | Meaning |
| --- | --- |
| Name | The name that scripts use |
| Phone number, UUID, username or group ID | Can be selected from the contacts and groups of the account |
| May send commands | Messages of this user are processed. For a group this applies to **every** member |
| ioBroker user | The commands of this person have the permissions of this ioBroker user, see below |
| Default recipient | Gets messages without a recipient. If nobody is marked, all users get them, but no groups |
| System messages | Gets messages of the notification-manager |

If a password is set, a person can also send `/password <phrase>` to become a user. After five wrong attempts the person is ignored for an hour.

### 4. Permissions

Every command runs with the permissions of an ioBroker user: the one of the sender, otherwise the one of the group, otherwise the *Default ioBroker user* (also for "Note to Self" and for users who logged in with the password). The default is `admin`, who may do everything. If the ioBroker user is disabled or deleted, the messages are refused.

For `/state` two things are checked:

1. The groups of the ioBroker user must be allowed to read or write states (admin, *Users*).
2. The access rights of the single state (admin, *Objects*). **A state without access rights is not restricted by them.** Set the *Default ACL* in the system settings once, then all these states get access rights. With the usual default, only administrators can write.

> **Important:** The permissions do not restrict text2command, smart-text2command and the assistant yet. With js-controller 7.2.5 or newer they are told which ioBroker user it is (`obj.user`), but they still execute commands with their own permissions. Somebody who should not control everything must not get *May send commands* as long as one of them is selected.

Scripts find the ioBroker user in the state `communicate.requestIobrokerUser`.

## Sending messages from scripts

```javascript
// to the default recipients
sendTo('signal.0', 'send', 'The washing machine is finished');

// to one user, with a picture
sendTo('signal.0', 'send', {
    recipient: 'Anna',
    text: 'Somebody is at the door',
    file: 'iobfile://cameras.0/door.jpg',
});

// to several recipients, formatted
sendTo('signal.0', 'send', { recipient: ['Anna', '+491700000000'], text: '**Alarm** in the cellar', textMode: 'styled' });
```

| Parameter | Meaning |
| --- | --- |
| `text` | The text |
| `recipient` | Name, phone number, UUID, username or group ID; several as an array or separated by commas |
| `title` | First line of the message |
| `file`, `files` | Data URL, `{data, contentType, fileName}` with base64, `iobfile://<adapter.0>/<path>`, `iobstate://<state ID>` or an http(s) URL. A path on the host works only if the settings allow it |
| `textMode` | `normal` or `styled` (`*italic*`, `**bold**`, `~strikethrough~`, `\|\|spoiler\|\|`, `` `monospace` ``) |
| `quote` | `{timestamp, author, text}`: replies to a message |
| `viewOnce` | `true`: the picture can be opened only once |

The answer is `{ok: true, sent: 1, id: '...'}` or `{error: '...', reason: '...'}`. With the `id` you can change the message later:

```javascript
sendTo('signal.0', 'send', { text: 'Washing machine: 40 minutes left' }, answer => {
    sendTo('signal.0', 'edit', { id: answer.id, text: 'Washing machine: finished' });
    // or: sendTo('signal.0', 'delete', { id: answer.id });
});
```

### Questions

```javascript
sendTo('signal.0', 'ask', {
    recipient: 'Anna',
    text: 'Nobody is at home. Close the shutters?',
    answers: ['Yes', 'No'],
    timeoutSec: 120,
}, { timeout: 130000 }, result => {
    if (result.answer === 'Yes') {
        // ...
    }
});
```

Signal has no buttons. Two to ten short answers are therefore shown as a poll, more or longer ones as a numbered list. The user can also type the answer or its number. Without `answers` every text is an answer. The result is `{answer, index, from}`, or `{timeout: true}`. If several people are asked, the first answer counts.

`sendTo('signal.0', 'help', {}, ...)` returns the complete description of all commands.

## States

All in `signal.0.communicate`:

| State | Meaning |
| --- | --- |
| `request` | The last accepted message as `[name]text` |
| `requestChatId`, `requestUserId`, `requestMessageId` | Chat, sender and timestamp of this message |
| `requestIobrokerUser` | The ioBroker user whose permissions apply to this message, e.g. `system.user.admin` |
| `requestVoiceText` | The recognised text of the last voice message |
| `requestRaw` | The last received event, only if it is enabled in the settings. **Also contains private messages** |
| `pathFile` | The last received file, if received files are saved |
| `response` | Write a text to send it to the default recipients, or `@Anna text` to one user |
| `responseJson` | Write JSON like the message of `send` |
| `requestResponse` | Write a text to answer the last message |
| `botSendChatId`, `botSendMessageId` | Chat and timestamp of the last sent message |
| `users` | Users who logged in with the password |
| `groups` | Groups of the account with their IDs |

`signal.0.info.connection` shows whether the adapter is connected to the server.

## Commands in the chat

- `/password <phrase>` or `/p <phrase>`: become a user, if a password is set
- `/state <ID>`: read a state; `/state <ID> <value>`: write it. Has to be enabled in the settings. The [permissions](#4-permissions) of the ioBroker user apply

All other texts go to text2command and to the assistant, if they are selected in the settings. With smart-text2command the assistant only gets what smart-text2command did not understand. If smart-text2command asks back ("Which room?"), answer within five minutes.

Messages that are older than two minutes are not executed (adjustable), so "open the garage" does nothing if ioBroker was off for an hour. The sender is told about it.

## Limits

- Signal has no buttons, keyboards or silent messages, so these features of the Telegram adapter do not exist here.
- The adapter does not support calls, and there are no Blockly blocks yet. In Blockly use the block *sendTo custom*.
- Changes and reactions of received messages are ignored.

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**
* (Garfonso) The port of the Docker container is reported to js-controller 8 or newer, so admin shows it as used

### 0.0.1 (2026-12-31)
* (Garfonso) First release: sends texts, pictures, files and questions to Signal users and groups and receives their messages
* (Garfonso) ioBroker can be controlled from the chat with text2command, smart-text2command, the assistant or `/state`
* (Garfonso) Needs a signal-cli-rest-api server. The adapter can run it in Docker

## License
MIT License

Copyright (c) 2026-2027 Garfonso <garfonso@mobo.info>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.