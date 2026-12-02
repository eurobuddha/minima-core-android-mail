# Minima Mail (MiniDapp)

On-chain, end-to-end encrypted mail for a Minima node, as a MiniDapp. It interoperates with the Minima Mail phone app
(`apks/mail`) and the desktop apps (Pandamonium / minimaCore Desktop): the same wire format, the same shared address,
the same identity and six-word address for the same node seed.

- A message is a `0.000000001` MINIMA coin sent to the shared address `0x434841494E4D41494C`, carrying a blob sealed to
  the recipient (`crypto_box_seal`) and signed by the sender (Ed25519), in coin state port 99. The inbox is every coin
  there that this identity can open.
- The six-word address is the first 66 bits of SHA-256 over the Mail key. It is published (only after a one-time
  notice) as a signed card in a `0.000000001` coin at `0x4D41494C4144445231`.
- The page (`index.html`) runs the desktop's Mail panel unchanged (`vendor/desktop/`, byte-identical to Pandamonium at a
  pinned commit; `scripts/parity.cjs` proves it). `service.js` runs in the node: it is the only scanner and the only
  beacon sender.

## Trust model: WRITE permission and the node seed

Minima Mail needs **WRITE** trust on the node. Without it, it shows how to grant it and does nothing else.

- The Mail identity is derived from the node seed (`vault action:seed`) at every start, in the page and in the service,
  through HKDF-SHA256 (`minima-comms-box-v1` / `-sign-v1`) into an X25519 and an Ed25519 key pair. It is held in memory
  only and never written anywhere. A WRITE MiniDapp can read the seed and spend the wallet; installing this one means
  trusting its code with both, exactly as for AtomiX.
- `checkmode` is asked on every service tick and before every send. If the wallet is locked or WRITE trust is revoked,
  the keys are dropped from memory, and scanning, notifications and publishing stop until trust returns.
- The stored state is bound to the identity's public key (`mm-owner`). If the node's seed changes under the same
  database, the old card stops being published, history is read again for the new identity, and the old identity's
  threads are hidden (not deleted).
- Notifications and service logs are broadcast by the node to every MiniDapp, so they never carry content. A
  notification says only "New mail" or "N new messages". Service logs are fixed codes (`MM-E-…`, `MM-W-…`, `MM-I-…`).

## Known limits and residual risks

- **R1: one-time key reuse on an upstream node.** On a node whose `Wallet.signData` is not synchronised (upstream Minima;
  minimaCore 1.6.7+ is), two sends signing at the same moment can reuse one Winternitz key leaf, which leaks that leaf's
  private key.
  - Minima Mail's own two contexts (page and service) never sign at once: there is one fenced send lease, which is never
    taken from a signer by time.
  - But the lease cannot cover the wallet itself or **another MiniDapp's** sends.
- **R4: linkability.** Every message carries the sender's wallet receiving address (so the other side can pay them), and
  every message and card coin is paid from one of the wallet's addresses. Anyone watching the chain can link a Mail
  address to wallet addresses.
- **Secrets in memory.** The arrays this code holds (seed bytes, HKDF outputs, the secret keys when trust is lost) are
  overwritten after use. Some copies cannot be erased from JavaScript:
  - the seed as a JS string in the node's reply;
  - the vendored crypto's own intermediates;
  - the ephemeral key of each seal;
  - the long-term keys while the app runs.
- **Payments.** A payment is recorded as an intent BEFORE the money moves.
  - If the node's answer is lost, it shows as "Payment outcome unknown". It is never retried and never deletable.
    After 10 minutes without an answer it can be checked off; the page and the service both make that move, with one
    conditional write, so it never depends on the service running. If a send is still being signed, the payment says
    so; a signer is treated as gone only after Mail (its service, or an open page) has seen its lease unchanged for
    5 minutes, checked at least every 2 minutes on one clock: no clock comparison between contexts.
  - The service resolves it to paid only when the node's own history shows ONE transaction that pays exactly that
    address, amount and token, spends at least one coin of this wallet, is on chain (1+ confirmation) and was made
    within an hour of the attempt. Two open payments with the same address, amount and token, or two such
    transactions, are never guessed: they stay unknown for the owner.
  - If the node is unresponsive, do not check a payment off: a send can still be waiting inside the node. Mail refuses
    the check-off itself while the node does not answer a simple read.
  - Only the owner, or the node's own denial in the Pending list, can say "not paid". The owner can check off only a
    payment whose outcome is unknown, never one still being sent or waiting in the Pending list. The record is kept
    ("checked: paid" / "checked: not paid") and a later match still records it as paid and sends the one receipt.
  - Send funds to a peer with an open payment first asks the owner to check (or to wait, while it is in flight).
  - Each correspondent is given one of the wallet's DEFAULT addresses: the ones a seed-phrase restore recreates
    (64 on a normal node, 32 under `-blockaskeyuses`, listed with `scripts`).
    - The least-used address is assigned, once and for good. Mail never creates a new key, because money sent to a
      non-default key would be invisible after a seed-only recovery.
    - With more correspondents than default addresses, addresses are shared. A payment to a shared address cannot be
      verified if another peer who shares it claims the same transaction.
  - A received payment shows "Received" only when all of these hold:
    - it is at least 3 blocks deep;
    - it pays the address given to THAT sender;
    - it is not the wallet's own spend;
    - it is not claimed by an earlier message.

    Anything else reads "Payment claimed — not verified".
  - A pay address is learned only from a peer's signed message with a newer signed date. Addresses from a pasted link or a
    backup are labelled as such.
  - Pay-address requests are answered automatically only for contacts and people you have written to (limits kept in the
    database). A stranger's request is shown, and adding them as a contact answers it.
- **What "Confirmed" means.** A message is "Confirmed" only when its own coin is seen on chain. Before that it is "Sent —
  waiting to see it on chain". A send left posting by a closed page becomes "Not seen on chain — it may not have been
  sent" after ten minutes. Retry re-posts the same message id, so the recipient keeps one copy.
- **Six words are 66 bits.** A key known only from a beacon, or only from mail it sent, must have its WHOLE key
  confirmed before the first send and before it is saved as a contact.
- **Backup / restore** uses the container shared with the phone and the desktop (PBKDF2-SHA256 120 000 + AES-256-GCM,
  ASCII passphrase). The file holds the PRIVATE keys. A restored identity takes precedence over the seed-derived one, as
  on the phone; it is kept sealed (nacl secretbox) under a key derived from the node seed, never in clear in the
  database. Whether the phone WebView lets the page download and pick files is a live-node check.
- **Languages:** English, 简体中文, Русский and Українська, chosen from the phone's or browser's language. The texts
  are the Mail panel's own subset of the desktop catalogs (`scripts/gen-i18n.cjs`, checked against the donor). The few
  sentences this MiniDapp rewords for honesty, and its own dialogs, are shown in English.
- **Not in this version:** QR camera scanning (paste
  instead).

## Build and test

```
npm test            # parity gate, vm tests, jsdom page tests, the Rhino gate (service.js as the node runs it), real H2
bash test/flood.sh  # 1000 messages in one block under the node's Rhino settings (slow: ~13 minutes)
./build.sh          # dist/minimamail-<version>.mds.zip (runs the parity gate first)
```

No package install is needed. jsdom is taken from the sibling AtomiX MiniDapp. The Rhino and H2 jars are copies already
in this workspace; set `RHINO_JAR` / `H2_JARS` to use others.
