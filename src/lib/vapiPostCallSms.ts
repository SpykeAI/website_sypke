import { supabase } from "@/lib/supabase";
import { normalizeToE164, sendTelnyxSms } from "@/lib/telnyx";
import { upsertTelnyxOutboundToInbox } from "@/lib/telnyxInboxSync";
import { sendOutboundSmsToGhlConversation } from "@/lib/ghl";

export const VAPI_PLUMBER_ASSISTANT_ID = "a4bc3641-def0-4816-b6f1-910c3e065fbb";

/**
 * Post-Call SMS Templates (Sri's Content).
 * Leave empty until Sri provides the final SMS copy; once populated (here or via Vercel env vars),
 * post-call SMS will start sending automatically after Plumber Assistant calls.
 *
 * Supported variables: {{customer_name}}, {{company_name}}
 */
const DEFAULT_CONNECTED_SMS_TEMPLATE = "";
const DEFAULT_VOICEMAIL_SMS_TEMPLATE = "";

const VOICEMAIL_ENDED_REASONS = new Set([
  "voicemail",
  "customer-did-not-answer",
]);

const SKIP_FAILED_REASONS = [
  "call.start.error",
  "error-",
  "failed-to-connect",
  "pipeline-error",
  "assistant-not-found",
  "phone-call-provider-closed-websocket",
];

function renderSmsTemplate(
  template: string,
  vars: { customerName: string; companyName: string }
): string {
  return template
    .replace(/\{\{\s*customer_name\s*\}\}/gi, vars.customerName || "there")
    .replace(/\{\{\s*company_name\s*\}\}/gi, vars.companyName || "your company")
    .trim();
}

export interface VapiEndOfCallPayload {
  message?: {
    type?: string;
    endedReason?: string;
    transcript?: string;
    summary?: string;
    call?: {
      id?: string;
      assistantId?: string;
      customer?: {
        number?: string;
        name?: string;
      };
      assistantOverrides?: {
        variableValues?: Record<string, any>;
      };
    };
    assistant?: {
      id?: string;
    };
    customer?: {
      number?: string;
      name?: string;
    };
    artifact?: {
      variableValues?: Record<string, any>;
      variables?: Record<string, any>;
    };
  };
}

export async function handleVapiEndOfCallSms(body: VapiEndOfCallPayload): Promise<{
  ok: boolean;
  action: "sent" | "skipped" | "ignored";
  reason?: string;
  callId?: string;
  to?: string;
  providerMessageId?: string;
}> {
  const msg = body?.message;
  if (!msg || msg.type !== "end-of-call-report") {
    return { ok: true, action: "ignored", reason: `Unhandled Vapi event: ${msg?.type || "unknown"}` };
  }

  const callId = msg.call?.id || `vapi_${Date.now()}`;
  const assistantId = msg.call?.assistantId || msg.assistant?.id || "";
  const endedReason = msg.endedReason || "";

  // 1. Only process calls for the Plumber Assistant (or comma-separated allowlist in env)
  const allowedIdsRaw = (process.env.VAPI_POST_CALL_ASSISTANT_IDS || VAPI_PLUMBER_ASSISTANT_ID).trim();
  const allowedIds = allowedIdsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (assistantId && !allowedIds.includes(assistantId)) {
    return {
      ok: true,
      action: "ignored",
      callId,
      reason: `Assistant ${assistantId} not enabled for post-call SMS`,
    };
  }

  // 2. Idempotency check in Supabase webhook_events
  const providerEventId = `vapi_eoc_${callId}`;
  const { data: existingEvent } = await supabase
    .from("webhook_events")
    .select("id")
    .eq("provider_event_id", providerEventId)
    .maybeSingle();

  if (existingEvent) {
    return { ok: true, action: "skipped", callId, reason: "Duplicate end-of-call-report already processed" };
  }

  await supabase.from("webhook_events").insert({
    provider_event_id: providerEventId,
    event_type: "vapi.end-of-call-report",
    status: "processing",
  });

  const finalizeEvent = async (status: string, errorSummary?: string) => {
    await supabase
      .from("webhook_events")
      .update({
        status,
        processed_at: new Date().toISOString(),
        ...(errorSummary ? { error_summary: errorSummary } : {}),
      })
      .eq("provider_event_id", providerEventId);
  };

  try {
    // 3. Skip if the call never connected due to a technical/transport error
    if (SKIP_FAILED_REASONS.some((prefix) => endedReason.toLowerCase().includes(prefix))) {
      await finalizeEvent("processed", `Skipped SMS: call ended with ${endedReason}`);
      return { ok: true, action: "skipped", callId, reason: `Technical call error: ${endedReason}` };
    }

    // 4. Resolve customer phone & template variables
    const rawCustomerPhone = msg.customer?.number || msg.call?.customer?.number || "";
    if (!rawCustomerPhone) {
      await finalizeEvent("processed", "Skipped SMS: no customer phone number in payload");
      return { ok: true, action: "skipped", callId, reason: "No customer phone number" };
    }

    const toNumber = normalizeToE164(rawCustomerPhone);
    const vars =
      msg.call?.assistantOverrides?.variableValues ||
      msg.artifact?.variableValues ||
      msg.artifact?.variables ||
      {};

    const customerName = String(
      msg.customer?.name || msg.call?.customer?.name || vars.customer_name || "there"
    ).trim();
    const companyName = String(vars.company_name || "your business").trim();

    // 5. Select SMS template (Connected vs Voicemail)
    const connectedTemplate = (
      process.env.VAPI_POST_CALL_SMS_TEXT || DEFAULT_CONNECTED_SMS_TEMPLATE
    ).trim();
    const voicemailTemplate = (
      process.env.VAPI_POST_CALL_VOICEMAIL_SMS_TEXT ||
      DEFAULT_VOICEMAIL_SMS_TEMPLATE ||
      connectedTemplate
    ).trim();

    const isVoicemail = VOICEMAIL_ENDED_REASONS.has(endedReason.toLowerCase());
    const chosenTemplate = isVoicemail ? voicemailTemplate : connectedTemplate;

    if (!chosenTemplate) {
      await finalizeEvent(
        "processed",
        `Awaiting Sri SMS content (callId=${callId}, to=${toNumber}, endedReason=${endedReason})`
      );
      return {
        ok: true,
        action: "skipped",
        callId,
        to: toNumber,
        reason: "SMS template not configured yet (awaiting Sri's SMS content)",
      };
    }

    // 6. Respect do_not_text opt-out
    const { data: contactData } = await supabase
      .from("contacts")
      .select("id, do_not_text")
      .eq("phone_e164", toNumber)
      .maybeSingle();

    if (contactData?.do_not_text) {
      await finalizeEvent("processed", `Skipped SMS: ${toNumber} is opted out (do_not_text)`);
      return { ok: true, action: "skipped", callId, to: toNumber, reason: "Contact opted out (do_not_text)" };
    }

    // 7. Render and send SMS via Telnyx
    const smsText = renderSmsTemplate(chosenTemplate, { customerName, companyName });
    const fromNumber = (
      process.env.VAPI_POST_CALL_SMS_FROM ||
      process.env.TELNYX_FROM_NUMBER ||
      "+13464770028"
    )
      .trim()
      .replace(/^["']|["']$/g, "");

    const telnyxRes = await sendTelnyxSms({
      to: toNumber,
      text: smsText,
      from: fromNumber,
    });

    if (!telnyxRes.ok || !telnyxRes.messageId) {
      await finalizeEvent("processed", `Telnyx send failed for ${toNumber}: ${telnyxRes.error}`);
      return {
        ok: false,
        action: "skipped",
        callId,
        to: toNumber,
        reason: telnyxRes.error || "Telnyx rejected SMS",
      };
    }

    const sentAt = new Date().toISOString();

    // 8. Mirror sent SMS into Admin Portal Inbox + GHL Conversations
    await Promise.allSettled([
      upsertTelnyxOutboundToInbox({
        providerMessageId: telnyxRes.messageId,
        fromNumber,
        toNumber,
        text: smsText,
        status: "accepted",
        sentAt,
        sentByLabel: "Vapi Plumber AI",
      }),
      sendOutboundSmsToGhlConversation({
        phone: toNumber,
        fromNumber,
        messageText: smsText,
        sentAt,
      }),
    ]);

    await finalizeEvent("processed");

    return {
      ok: true,
      action: "sent",
      callId,
      to: toNumber,
      providerMessageId: telnyxRes.messageId,
    };
  } catch (err: any) {
    await finalizeEvent("error", err?.message || "Unhandled Vapi webhook error");
    return { ok: false, action: "skipped", callId, reason: err?.message };
  }
}
