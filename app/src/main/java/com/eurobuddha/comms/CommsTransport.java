package com.eurobuddha.comms;

import org.json.JSONObject;

/**
 * Sends a message: seal it in-app, then post it as a 0.001-Minima coin whose state[99] carries the
 * sealed blob, to the shared ChainMail address. The node is pure transport — it never sees plaintext.
 */
public final class CommsTransport {

    /** "CHAINMAIL" in hex — the one shared address everyone posts to + monitors (privacy is by encryption). */
    public static final String CHAINMAIL_ADDRESS = "0x434841494E4D41494C";

    /** Minima is feeless, so the only cost is this amount, which is locked (lost) at the shared address.
     *  1 nano-Minima — effectively free, still a clean valid coin. */
    public static final String MESSAGE_AMOUNT = "0.000000001";

    public interface SendCb {
        void onSent();
        /** @param uncertain true when the outcome is unknown (the node never replied in time, so the send may have
         *  been posted); false for a definite failure (nothing was posted). */
        void onFailed(String message, boolean uncertain);
    }

    /** Texts that say the node may already have acted on the command: our own timeout, the SDK's "outcome unknown" family
     *  (transporterror texts and the unknownOutcome() wrapper), and the two SDK read failures that the SDK reports as an
     *  ordinary {status:false,error} although the node has already run the command. */
    private static boolean saysOutcomeUnknown(String e) {
        if (e == null) return true;
        String t = e.trim();
        return NodeApi.ERR_NO_RESPONSE.equals(t)
                || t.contains("Outcome remains unknown") || t.contains("Outcome unknown") || t.contains("outcome is unknown")
                || t.equals("Node returned an invalid JSON response")
                || t.startsWith("Failed to read large response")
                || t.startsWith("Node reply could not be reassembled");
    }

    /** onError path (the transport failed before any node reply). DEFINITE (false): the app isn't enabled, or the text says
     *  nothing was sent ("No command was sent." / "Nothing was sent."), or the connection is closed. UNCERTAIN (true):
     *  the timeout, every "outcome unknown" text, and anything unrecognised. */
    static boolean isUncertain(String nodeError) {
        if (saysOutcomeUnknown(nodeError)) return true;
        String t = nodeError.trim();
        if (NodeApi.ERR_NOT_ENABLED.equals(t) || t.equals("Node connection is closed.")
                || t.endsWith("No command was sent.") || t.endsWith("Nothing was sent.")) return false;
        return true;
    }

    /** status:false reply path: the node answered with a refusal, so it is definite, except the SDK texts above. */
    static boolean isUncertainRefusal(String error) {
        return error != null && saysOutcomeUnknown(error);
    }

    public static void send(NodeApi node, CryptoProvider crypto, MailMessage m, SendCb cb) {
        final String blob;
        try {
            blob = crypto.seal(m.topublickey, m.toWire());
        } catch (Exception e) {
            cb.onFailed("encrypt failed: " + e.getMessage(), false);
            return;
        }
        sendBlob(node, blob, cb);
    }

    /** Post an already-sealed blob — lets a caller seal once (e.g. to size-check it) and then send it.
     *  The send is pinned to a signable wallet coin ({@link SendPin}) so shared-node beacon dust can't
     *  be selected and NPE the signer — a failed send still burns a WOTS key-use for nothing. */
    public static void sendBlob(NodeApi node, String blobHex, SendCb cb) {
        try {
            JSONObject state = new JSONObject();
            state.put("99", "0x" + blobHex);   // hex-typed state value, read back the same way
            String cmd = "send amount:" + MESSAGE_AMOUNT + " address:" + CHAINMAIL_ADDRESS + " tokenid:0x00 state:" + state;
            SendPin.pin(node, cmd, pinned -> node.cmd(pinned, new NodeApi.Cb() {
                @Override public void onResult(JSONObject j) {
                    // status:true = accepted; pending:true = queued via the pending app (node locked)
                    if (j.optBoolean("status", false) || j.optBoolean("pending", false)) cb.onSent();
                    else {   // the node answered: a definite refusal (bar the SDK read-failure texts, see isUncertainRefusal)
                        String err = j.optString("error", "the node rejected the send");
                        cb.onFailed(err, isUncertainRefusal(err));
                    }
                }
                @Override public void onError(String message) { cb.onFailed(message, isUncertain(message)); }
            }));
        } catch (Exception e) {
            cb.onFailed(e.getMessage(), false);   // thrown before the command was issued
        }
    }

    private CommsTransport() {}
}
