import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { mapTelnyxOutboundStatus, upsertTelnyxOutboundToInbox } from "@/lib/telnyxInboxSync";

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const event = body?.data;
    if (!event) {
      return NextResponse.json({ received: true });
    }

    const eventId = event?.id || `status_${Date.now()}`;
    const eventType = event?.event_type;
    const payload = event?.payload;
    const providerMsgId = payload?.id;

    if (!providerMsgId) {
      return NextResponse.json({ received: true });
    }

    // Deduplication
    const { data: existingEvent } = await supabase
      .from("webhook_events")
      .select("id")
      .eq("provider_event_id", eventId)
      .maybeSingle();

    if (existingEvent) {
      return NextResponse.json({ received: true, note: "Already processed" });
    }

    await supabase.from("webhook_events").insert({
      provider_event_id: eventId,
      event_type: eventType || "message.status",
      status: "processing",
    });

    const recipientStatus = payload?.to?.[0]?.status;
    const newStatus = mapTelnyxOutboundStatus(eventType, recipientStatus);
    const errorCode =
      payload?.errors?.[0]?.detail || payload?.errors?.[0]?.title || payload?.errors?.[0]?.code || null;

    await upsertTelnyxOutboundToInbox({
      providerMessageId: providerMsgId,
      fromNumber: payload?.from?.phone_number || "",
      toNumber: payload?.to?.[0]?.phone_number || "",
      text: payload?.text || "",
      status: newStatus,
      sentAt: payload?.sent_at || payload?.completed_at || event?.occurred_at || null,
      errorCode,
      sentByLabel: "Telnyx GHL Outbound",
    });

    await supabase
      .from("webhook_events")
      .update({ status: "processed", processed_at: new Date().toISOString() })
      .eq("provider_event_id", eventId);

    return NextResponse.json({ received: true });
  } catch (error: any) {
    console.error("Error in /api/webhooks/telnyx/status:", error);
    return NextResponse.json({ received: true, error: error?.message }, { status: 200 });
  }
}
