# minimaMail Android UX review · 0.5.28 local build

The contact workflow now has visible actions for sharing, editing a local name and deleting a contact. People can share their own card directly from Contacts. Each card carries the six words and a direct Mail link that can be pasted back into Add contact. Sharing uses the Android app chooser.

The review covered setup and identity, address publication and lookup, inbox and archive, composing and replying, outbox retry, contacts, payments, settings and encrypted backup. The findings below come from following the Android code paths. Contact management and sharing also have an Android UI test. The review did not send funds or import a backup on either phone.

| Priority | Where the user encounters it | What happens | Change to make before release |
| --- | --- | --- | --- |
| Major | Send funds → payment result | A node response with `pending=true` reaches the success path. Mail displays “Sent”, saves a payment bubble and attempts a receipt before it has evidence of execution. | Show “Awaiting node approval” for pending payments. Reconcile the transaction before showing success or sending the receipt. |
| Major | New message → Back or × | Both actions pop the compose view. Unsent recipient, subject and body are lost without a draft or discard prompt. | Keep the draft locally and restore it on reopening. Offer an explicit discard action. |
| Major | Your key → Restore from a backup | The password prompt asks for the backup passphrase. Completing it can switch the active Mail identity and merge contacts and messages, without showing whose identity the user is about to adopt. | After decryption, preview the old and incoming six-word identities and the record counts. Confirm before applying. |
| Minor | Send funds → Review | An invalid amount or address shows a toast after the entry dialog closes. Correcting one field means starting again. | Keep the form open, mark the invalid field and retain the other entries. |
| Minor | Inbox → reading an older message | When a scan finds new mail, the open thread reloads and scrolls to the bottom, even when the mail arrived in another thread. | Preserve the reader’s position. Follow new messages automatically when the reader is already at the bottom. |
| Minor | Inbox and drawer | The unread badge counts unread messages. A thread’s unread styling uses only its latest row, so an earlier unread message can have no visible unread marker on the thread. | Compute unread state across all incoming messages in that thread. |
| Minor | Standalone Android navigation with TalkBack | Several icon-only actions, including New message, Close and conversation options, lack a spoken action label. The new contact controls have labels. | Label each actionable icon by its purpose and verify the compose and reply journeys with TalkBack. |

## Source locations

All Android UI references below are in [MainActivity.java](../app/src/main/java/com/eurobuddha/mail/MainActivity.java).

- Payment states and entry validation — `doPayChecked`, `showSendFundsSheet`, `trySendFunds`.
- Drafts and reading position — `buildCompose`, `onBackPressed`, `reloadConversation`, `onScanDone`.
- Restore — `promptBackupPass`, `doImport`.
- Unread state and accessibility — `ChatListAdapter.onBindViewHolder`, `rebuildNav`, `buildThreadList`, `iconBtn`.
