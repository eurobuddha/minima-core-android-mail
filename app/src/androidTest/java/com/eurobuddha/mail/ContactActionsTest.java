package com.eurobuddha.mail;

import static org.junit.Assert.*;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import androidx.core.view.GravityCompat;
import androidx.drawerlayout.widget.DrawerLayout;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import com.eurobuddha.comms.CommsDb;
import com.eurobuddha.comms.CommsIdentity;
import com.eurobuddha.comms.MailMessage;
import com.eurobuddha.comms.Sodium;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;
import org.junit.Test;

public class ContactActionsTest {
    private final Instrumentation device = InstrumentationRegistry.getInstrumentation();

    private AccessibilityNodeInfo find(AccessibilityNodeInfo node, String label, boolean editable) {
        if (node == null) return null;
        if ((!editable || node.isEditable()) && (label.contentEquals(String.valueOf(node.getContentDescription()))
                || label.equalsIgnoreCase(String.valueOf(node.getText()))
                || label.contentEquals(String.valueOf(node.getHintText())))) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo match = find(node.getChild(i), label, editable);
            if (match != null) return match;
        }
        return null;
    }

    private AccessibilityNodeInfo item(String label, boolean editable) {
        long until = SystemClock.uptimeMillis() + 5000;
        do {
            AccessibilityNodeInfo row = find(device.getUiAutomation().getRootInActiveWindow(), label, editable);
            if (row != null) return row;
            SystemClock.sleep(60);
        } while (SystemClock.uptimeMillis() < until);
        throw new AssertionError("Missing UI item: " + label);
    }

    private void tap(String label) {
        AccessibilityNodeInfo row = item(label, false);
        while (row != null && !row.isClickable()) row = row.getParent();
        assertNotNull("Clickable " + label, row);
        assertTrue(row.performAction(AccessibilityNodeInfo.ACTION_CLICK));
        device.waitForIdleSync();
    }

    private void setText(String original, String value) {
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
        assertTrue(item(original, true).performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args));
    }

    private String share(String action, String expectedKey) {
        Intent[] sent = {null};
        Instrumentation.ActivityMonitor monitor = new Instrumentation.ActivityMonitor() {
            @Override public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (!Intent.ACTION_CHOOSER.equals(intent.getAction())) return null;
                sent[0] = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                return new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
            }
        };
        device.addMonitor(monitor);
        try {
            tap(action);
            device.waitForIdleSync();
            assertNotNull("Android chooser received a share", sent[0]);
            assertEquals(Intent.ACTION_SEND, sent[0].getAction());
            assertEquals("text/plain", sent[0].getType());
            assertNull(sent[0].getPackage());
            String payload = sent[0].getStringExtra(Intent.EXTRA_TEXT);
            assertEquals(expectedKey, MailAddress.directKey(payload));
            return payload;
        } finally { device.removeMonitor(monitor); }
    }

    @Test public void renameShareDeleteAndReAddFromSharedText() {
        MailAddress.init(device.getTargetContext());
        CommsIdentity own = identity("owner"), peer = identity("contact");
        String key = peer.publicId();
        String thread = UUID.randomUUID().toString();
        try (CommsDb db = new CommsDb(device.getTargetContext())) {
            String legacy = key.substring(2).toUpperCase(Locale.ROOT);
            assertTrue(db.addContact("Fixture typo", legacy));
            MailMessage message = new MailMessage();
            message.hashref = thread; message.randomid = thread; message.incoming = true;
            message.frompublickey = key; message.message = "Original fixture";
            long original = db.insert(message);
            try (ActivityScenario<MainActivity> screen = ActivityScenario.launch(MainActivity.class)) {
                screen.onActivity(a -> {
                    a.adoptIdentity(own);
                    android.view.ViewGroup content = a.findViewById(android.R.id.content);
                    ((DrawerLayout) content.getChildAt(0)).openDrawer(GravityCompat.START, false);
                });
                tap("Contacts");
                share("Share my contact", own.publicId());
                tap("Contact options for Fixture typo");
                String card = share("Share contact", key);
                tap("Contact options for Fixture typo");
                tap("Edit name");
                setText("Fixture typo", "Fixture corrected");
                tap("SAVE");
                assertEquals("Fixture corrected", db.contactName(key));
                tap("Contact options for Fixture corrected");
                tap("Delete contact");
                tap("CANCEL");
                assertEquals("Fixture corrected", db.contactName(legacy));
                tap("Contact options for Fixture corrected");
                tap("Delete contact");
                tap("DELETE");
                assertNull(db.contactName(key));
                assertEquals("Original fixture", db.message(original).message);
                tap("Add contact");
                setText("Name", "Fixture re-added");
                setText("Six words, contact link or Mail key", card);
                tap("ADD");
                item("Contact options for Fixture re-added", false);
                assertEquals("Fixture re-added", db.contactName(key));
                assertEquals("Original fixture", db.message(original).message);
            } finally {
                for (String[] row : db.contacts()) {
                    if (key.equals(MailAddress.canonicalKey(row[2]))) db.deleteContact(Long.parseLong(row[0]));
                }
                db.deleteThread(thread);
            }
        }
    }

    private static CommsIdentity identity(String label) {
        return CommsIdentity.fromSeed(Sodium.get(), ("contact-action-test-" + label).getBytes(StandardCharsets.UTF_8));
    }
}
