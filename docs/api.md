# API

Everything is exported from `@nickbur/hushgard-bot-sdk`.

## Registration

```ts
const { botId, orgId, name, publicKeyId, fingerprint } = await registerBot({
    nodeUrl: 'https://chat.example.com',
    registrationToken: 'hgreg_...',
    store,
    newKey: false,
});
```

`registerBot` makes the bot's identity (Ed25519 and X-Wing), saves it in the store and publishes the public half. Registering again keeps the key and renews the token. `newKey: true` makes a new key, after a revocation or a lost machine: the bot leaves its chats and waits for a new endorsement.

The command line does the same: `hushgard-bot register [--new-key]`, `hushgard-bot set-token`, `hushgard-bot fingerprint`, `hushgard-bot trust <userId> <key id>`. It reads `HUSHGARD_NODE_URL`, `HUSHGARD_BOT_PASSPHRASE`, `HUSHGARD_BOT_STORE`, `HUSHGARD_REGISTRATION_TOKEN` and `HUSHGARD_BOT_TOKEN`. `register` and `set-token` read their token from the environment or standard input, never from an argument.

A registration that fails leaves a store that already works as it was.

The node address starts with `https://`. Plain HTTP is accepted for `localhost`, `127.0.0.1`, `[::1]` and names ending in `.localhost` or `.test`, or with `allowInsecureHttp: true`.

## A new token

When an admin replaces the bot token, the old one stops at once: `start` rejects with `HushgardApiError` (status 401), and its message says what to do. The keys stay.

```ts
await setBotToken({ store, botToken });
```

`setBotToken` asks the server with the new token first and stores it only when it belongs to this bot and this key. Stop the bot before you call it: a running one writes its own state over the store. A program that holds a `Bot` calls `await bot.setToken(botToken)` and then `start` again. On the command line, `hushgard-bot set-token` reads the token from `HUSHGARD_BOT_TOKEN` or standard input, never from an argument.

## Stores

A `BotStore` keeps the bot's state: its keys, token, place in the event stream, pinned keys, verified member logs and your values.

```ts
interface BotStore {
    load(): Promise<BotState | null>;
    save(state: BotState): Promise<void>;
}
```

- `new FileStore(path, passphrase)` or `FileStore.fromEnv()`: one encrypted file, written atomically. The passphrase has at least 12 characters.
- `new MemoryStore()`: nothing outlives the process. For tests.

A store of your own has to protect what it keeps: the state contains the private keys. It has to keep the whole state: dropping the member logs, the key versions or the decided commands (`claimed`) lets a server serve old ones again.

## Bot.connect

```ts
const bot = await Bot.connect({ store });
```

| Option            | Default           | Meaning                                                               |
| ----------------- | ----------------- | --------------------------------------------------------------------- |
| `store`           | required          | Where the registered bot lives                                        |
| `trustedKeys`     | none              | `{ [userId]: keyId[] }`, keys you checked. For those people no other key counts       |
| `verifier`        | `pinOnFirstUse`   | `accept(identity, knownKeyIds)` decides about each new key of a person you did not list |
| `maxCommandAgeMs` | 10 minutes        | Commands and clicks sent longer ago are refused, by their `sentAt`     |
| `maxFileBytes`    | 100 MB            | Cap for uploads and downloads                                         |
| `keyWaitMs`       | 60 seconds        | How long a send waits for members to make a chat's next key           |
| `pollSeconds`     | 25                | Length of one long poll                                               |
| `onError`         | a process warning | A handler that threw, or a failed request of the event loop           |
| `onRejected`      | none              | Content the bot refused, with a reason                                |
| `onKeyChange`     | none              | A person's key that was refused: `{ userId, publicKeyId, trusted }`   |
| `perChat`         | off               | Handle chats independently, so a slow or failing one holds up no other |
| `onStalled`       | none              | With `perChat`: a chat is being tried again (the error), or went through (`null`) |
| `chatBacklog`     | 500               | With `perChat`: events of one chat held in memory before the rest waits in the node's log |

`bot.id`, `bot.name`, `bot.fingerprint` and `await bot.status()` (`pending`, `active`, `revoked`) describe the bot.

## Handlers

```ts
bot.command(name, { description, usage }, handler);
bot.action(actionId, handler);
bot.onMessage(handler);
bot.onEdit(handler);
bot.onDelete(handler);
await bot.start();
bot.stop();
```

A command name is 1 to 32 characters of `a-z`, `0-9`, `_` and `-`. A bot has at most 50.

A command handler gets `{ chatId, command, args, user, threadParentId, reply(content) }`. An action handler gets `{ chatId, actionId, value, messageId, user, reply(content), update(content) }`. `user` is `{ userId, role, name }`, where `role` is the role in the chat from the signed member log (`owner`, `admin`, `moderator`, `member`). Check it before doing anything that matters.

`onMessage` and `onEdit` get an `IncomingMessage` (`viewOnce` is set on a view once message: don't keep or pass on
its content): `id`, `chatId`, `seq`, `threadParentId`, `kind`, `text`, `attachment`, `replyTo`, `voice`, `mentions`, `actions`, `author`, `keyVersion`, `createdAt`, `edited`.

Events are handled one after another. A handler that takes long should start the work and return, as the deploy example does.
With `perChat` that holds within each chat only: chats run side by side, a chat that fails is tried again on its own, and
the saved position moves past an event once it and everything before it is handled. A chat that falls more than
`chatBacklog` events behind keeps only that many in memory and reads the rest from the node once it has caught up.

Delivery: a message is handled at least once (a crash during the handler repeats it), a command or a click at most once.

`start` resolves after `stop`. It rejects, without retrying, when the node no longer takes the token (`HushgardApiError` with status 401) or the bot is not endorsed (`HushgardBotError` `bot_not_active`). What was not handled stays for the next start. Other failures are retried with growing waits.

## Commands and clicks on the wire

A member's app sends a command or a click as a hidden message, encrypted and signed like any other:

```
bot_command: { botId, command, args, sentAt }
bot_action:  { botId, messageId, actionId, value, sentAt }
```

`sentAt` is the time on the sender's device, ISO-8601, under the sender's signature. The SDK takes the age from it and never from the server's clock: a command or click sent more than `maxCommandAgeMs` ago, or more than 2 minutes ahead of the bot's clock, is refused as `stale`, and one without `sentAt` as `malformed`. Keep the clock of the bot's server in sync.

The ids of decided commands and clicks are kept in the store until they are too old to be accepted again. A replayed one is ignored.

## Writing

```ts
const sent = await bot.send(chatId, {
    text: 'Build 42 is ready',
    mentions: [userId],
    actions: [{ type: 'button', id: 'promote', label: 'Promote', value: '42', style: 'primary' }],
    file: { name: 'report.txt', mime: 'text/plain', data },
});
await bot.reply(message, { text: 'Looking into it' });
await bot.edit(sent, { text: 'Build 42 was promoted' });
await bot.delete(sent);
```

- `send(chatId, { ..., threadParentId, id })`: `id` is a UUID of your choice. Sending again with the same id stores one message.
- `reply(message, content)` answers in the message's thread.
- `edit` replaces the whole content. Buttons you leave out are gone. A file the bot sent stays unless you give another.
- `replyTo` quotes a message, `voice: { duration }` makes the attached file a voice message and `extra` adds fields of
  your own to the encrypted payload (they never replace the fields the apps read). `routing` adds fields the server
  reads in the clear, for server routes that take some: never put content there.
- Text is Markdown, as the apps show it. `escapeMarkdown(text)` keeps text from outside from turning into links or formatting.
- Buttons and menus: at most 10 in a message, labels up to 80 characters, values up to 200, menus up to 25 options (`ACTION_LIMITS`).

A menu:

```ts
{ type: 'menu', id: 'env', label: 'Environment', options: [{ label: 'Staging', value: 'staging' }] }
```

## Reading and files

```ts
const messages = await bot.history(chatId, { limit: 50 });
const bytes = await bot.download(messages[0]!);
const ref = await bot.upload(chatId, { name, mime, data });
await bot.send(chatId, { attachment: ref });
const chats = await bot.chats();
const members = await bot.members(chatId);
```

`history` returns verified messages, oldest first, and reports the rest through `onRejected`. `download` checks the whole file against the hash in its message before it returns a byte. An upload that no message names within 7 days is deleted.

## Other events and routes

```ts
bot.onEvent(async (event) => {
    // { cursor, type, chatId, createdAt, data }
});
const info = await bot.request('GET', '/me');
```

`onEvent` sees every event of the server after the SDK handled it, and the event is acknowledged when the handler is
done. Its `data` is the server's word: only messages, edits, commands and clicks are verified. `request` calls a route
of the server's bot API with the bot token. An incoming message's `payload` holds every field its author wrote.

## Your own values

```ts
await bot.data.set('last-build', 42);
bot.data.get<number>('last-build');
await bot.data.delete('last-build');
```

They are kept in the store, encrypted with the keys.

## Errors

`HushgardApiError` carries the server's `status` and `code`. `HushgardBotError` carries one of these codes:

| Code               | When                                                             |
| ------------------ | ---------------------------------------------------------------- |
| `not_registered`   | The store holds no registered bot                                |
| `store_in_use`     | The registration token is for another bot than the store holds   |
| `store_locked`     | Wrong passphrase or a damaged store                              |
| `bot_not_active`   | No admin vouches for the bot's key                               |
| `key_unavailable`  | No member has given the bot this chat's key                      |
| `key_rotation_due` | Someone left and no member made the next key yet                 |
| `chat_unverified`  | The chat's member log failed its check, or there is none yet     |
| `invalid_content`  | The content does not fit the message format                      |
| `file_mismatch`    | The stored file is not the one its message names                 |
| `file_too_large`   | Over `maxFileBytes`                                              |

`onRejected` reasons: `undecryptable`, `untrusted_key`, `bad_signature`, `not_member`, `stale`, `unknown_command`, `unknown_action`, `malformed`, and `key_rejected` for a room key version (with `detail`).
