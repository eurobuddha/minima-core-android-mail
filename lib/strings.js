/*
 * strings.js: the few English sentences of the vendored desktop UI (vendor/desktop/mail.js, kept byte-identical) that
 * are untrue inside a MiniDapp ("this computer", "minimaCore Desktop"). i18n.js reads an English catalog entry before
 * the key itself, so these replace the words without touching the vendored file. test/run.js proves every key still
 * occurs in vendor/desktop/mail.js, so a donor update cannot silently orphan one.
 */
(function () {
  'use strict';
  I18N.add('en', {
    'minimaCore Desktop': 'Minima Mail MiniDapp',
    // audit P2: "received" needs a deep payment to an address handed to THAT sender; anything else is only a claim
    'Not verified: this node has not found this payment. Check your balance before relying on it.': 'Payment claimed — not verified: this node cannot tie it to the sender. Check your balance before relying on it.',
    // Send funds stopped because a previous payment's outcome is not checked yet (lib/shell.js checkOpenPayments)
    'No funds available to send.': 'Not sending: check the earlier payment first.',
    // audit S7: the MiniDapp says only what it knows. "Confirmed" is shown once the message's own coin is seen on chain;
    // before that a submitted message is "sent", and a failed one was "not seen on chain" (it may still have gone).
    'It never reached the chain. It is removed from this computer and cannot be undone.': 'It was not seen on chain. It is removed from this MiniDapp and cannot be undone.',
    'On-chain{sentblock} — confirming': 'Sent{sentblock} — waiting to see it on chain',
    'On-chain': 'Sent',
    "Failed — didn't reach the chain": 'Not seen on chain — it may not have been sent',
    'Failed — retry from Outbox': 'Not seen on chain — see the Outbox',
    'Every message in it is removed from this computer. It cannot be undone.': 'Every message in it is removed from this MiniDapp. It cannot be undone.',
    'Every message in it is removed from this computer.': 'Every message in it is removed from this MiniDapp.',
    'This replaces the identity, contacts and messages on this computer.': 'This replaces the identity, contacts and messages in this MiniDapp.',
    "Every message is a tiny coin (0.000000001 MINIMA) sent to one shared address, carrying a sealed blob only the recipient can open. It is delivered with the next block — usually 1 to 3 minutes — and waits in your Outbox until it is on-chain.\n\nYour identity comes from this node's seed. There is no server and no Maxima involved.\n\nThis does NOT interoperate with the web ChainMail MiniDapp — it is its own on-chain network, shared with the Minima Mail phone app.":
      "Every message is a tiny coin (0.000000001 MINIMA) sent to one shared address, carrying a sealed blob only the recipient can open. It is delivered with the next block — usually 1 to 3 minutes — and waits in your Outbox until it is on-chain.\n\nYour identity comes from this node's seed, so it is the same Mail address the Minima Mail phone and desktop apps show for this node. There is no server and no Maxima involved.\n\nThis does NOT interoperate with the old ChainMail MiniDapp (1.x) — it is its own on-chain network, shared with the Minima Mail phone app and the desktop apps."
  });
})();
