import { supabase } from "@/lib/supabase";
import { normalizeToE164 } from "@/lib/telnyx";

export interface UpsertOutboundParams {
  providerMessageId: string;
  fromNumber?: string | null;
  toNumber?: string | null;
  text?: string | null;
  status: string;
  sentAt?: string | null;
  errorCode?: string | null;
  sentByLabel?: string;
}

const STATUS_PRIORITY: Record<string, number> = {
  pending: 1,
  accepted: 2,
  sent: 3,
  delivered: 4,
  failed: 4,
};

/**
 * Fetches full message details from Telnyx v2 API if webhook payload omitted text or endpoints.
 */
async function fetchTelnyxMessageDetails(providerMessageId: string): Promise<{
  text?: string;
  fromNumber?: string;
  toNumber?: string;
  sentAt?: string;
  status?: string;
} | null> {
  const apiKey = (process.env.TELNYX_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!apiKey || !providerMessageId) return null;

  try {
    const res = await fetch(`https://api.telnyx.com/v2/messages/${encodeURIComponent(providerMessageId)}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      cache: "no-store",
    });

    if (!res.ok) return null;
    const json = await res.json();
    const d = json?.data;
    if (!d) return null;

    return {
      text: d.text || d.original_text || "",
      fromNumber: d.from?.phone_number || "",
      toNumber: d.to?.[0]?.phone_number || "",
      sentAt: d.sent_at || d.completed_at || d.received_at || null,
      status: d.to?.[0]?.status || "",
    };
  } catch (err) {
    console.error("Failed to fetch Telnyx message details:", err);
    return null;
  }
}

/**
 * Maps Telnyx event_type + recipient status to internal Inbox message status.
 */
export function mapTelnyxOutboundStatus(eventType?: string | null, recipientStatus?: string | null): string {
  if (eventType === "message.delivered" || recipientStatus === "delivered") {
    return "delivered";
  }
  if (
    eventType === "message.failed" ||
    eventType === "message.undelivered" ||
    recipientStatus === "delivery_failed" ||
    recipientStatus === "sending_failed" ||
    recipientStatus === "failed"
  ) {
    return "failed";
  }
  if (eventType === "message.sent" || recipientStatus === "sent") {
    return "sent";
  }
  if (recipientStatus === "queued" || recipientStatus === "sending") {
    return "accepted";
  }
  return "sent";
}

/**
 * Ensures any Telnyx Outbound SMS (whether sent via Admin Portal, GHL, Pabbly, or Telnyx API)
 * is recorded in Supabase `contacts`, `conversations`, and `messages` so it reflects in Inbox.
 */
export async function upsertTelnyxOutboundToInbox(params: UpsertOutboundParams): Promise<{
  ok: boolean;
  action: "updated" | "inserted" | "skipped";
  messageId?: string;
  conversationId?: string;
  reason?: string;
}> {
  const { providerMessageId } = params;
  if (!providerMessageId) {
    return { ok: false, action: "skipped", reason: "Missing providerMessageId" };
  }

  // 1. Check if this provider_message_id already exists in Supabase
  const { data: existingMsg } = await supabase
    .from("messages")
    .select("id, status, conversation_id")
    .eq("provider_message_id", providerMessageId)
    .maybeSingle();

  if (existingMsg) {
    const currentRank = STATUS_PRIORITY[existingMsg.status] || 0;
    const nextRank = STATUS_PRIORITY[params.status] || 0;

    if (nextRank >= currentRank) {
      await supabase
        .from("messages")
        .update({
          status: params.status,
          error_code: params.errorCode ?? null,
        })
        .eq("id", existingMsg.id);
    }

    return {
      ok: true,
      action: "updated",
      messageId: existingMsg.id,
      conversationId: existingMsg.conversation_id,
    };
  }

  // 2. Resolve missing text / phone details from Telnyx API if needed
  let rawFrom = params.fromNumber || "";
  let rawTo = params.toNumber || "";
  let cleanText = (params.text || "").trim();
  let sentAt = params.sentAt || null;

  if (!cleanText || !rawTo) {
    const fetched = await fetchTelnyxMessageDetails(providerMessageId);
    if (fetched) {
      if (!cleanText && fetched.text) cleanText = fetched.text.trim();
      if (!rawFrom && fetched.fromNumber) rawFrom = fetched.fromNumber;
      if (!rawTo && fetched.toNumber) rawTo = fetched.toNumber;
      if (!sentAt && fetched.sentAt) sentAt = fetched.sentAt;
    }
  }

  if (!rawTo) {
    return { ok: false, action: "skipped", reason: "Missing recipient phone number" };
  }

  const normalizedTo = normalizeToE164(rawTo);
  const normalizedFrom = normalizeToE164(
    rawFrom || process.env.TELNYX_FROM_NUMBER || "+13464770028"
  );
  const effectiveSentAt = sentAt || new Date().toISOString();

  // 3. Race-condition guard: match an in-flight pending message sent by /api/sms/send in the last 60s
  const cutoffIso = new Date(Date.now() - 60 * 1000).toISOString();
  const { data: pendingRows } = await supabase
    .from("messages")
    .select("id, conversation_id, body")
    .eq("direction", "outbound")
    .eq("to_number", normalizedTo)
    .eq("status", "pending")
    .is("provider_message_id", null)
    .gte("created_at", cutoffIso)
    .order("created_at", { ascending: false })
    .limit(3);

  if (pendingRows && pendingRows.length > 0) {
    const matchedPending = pendingRows.find((r) => {
      const stripped = (r.body || "")
        .replace(/\n?<!--sent_by:(.*?)-->/g, "")
        .replace(/\n?<!--bulk_campaign:(.*?)-->/g, "")
        .trim();
      return !cleanText || stripped === cleanText;
    });

    if (matchedPending) {
      await supabase
        .from("messages")
        .update({
          provider_message_id: providerMessageId,
          status: params.status,
          sent_at: effectiveSentAt,
          error_code: params.errorCode ?? null,
        })
        .eq("id", matchedPending.id);

      return {
        ok: true,
        action: "updated",
        messageId: matchedPending.id,
        conversationId: matchedPending.conversation_id,
      };
    }
  }

  // 4. Find or Create Contact
  let contactId: string | undefined;
  const { data: existingContact } = await supabase
    .from("contacts")
    .select("id")
    .eq("phone_e164", normalizedTo)
    .maybeSingle();

  if (existingContact) {
    contactId = existingContact.id;
  } else {
    const { data: newContact, error: contactErr } = await supabase
      .from("contacts")
      .insert({
        phone_e164: normalizedTo,
        display_name: normalizedTo,
        do_not_text: false,
      })
      .select("id")
      .single();

    if (contactErr || !newContact) {
      return { ok: false, action: "skipped", reason: contactErr?.message || "Failed to create contact" };
    }
    contactId = newContact.id;
  }

  // 5. Find or Create Conversation (do NOT increment unread_count for outbound messages)
  let conversationId: string | undefined;
  const { data: existingConv } = await supabase
    .from("conversations")
    .select("id, last_message_at")
    .eq("contact_id", contactId)
    .maybeSingle();

  if (existingConv) {
    conversationId = existingConv.id;
    const shouldAdvanceTimestamp =
      !existingConv.last_message_at ||
      new Date(effectiveSentAt).getTime() > new Date(existingConv.last_message_at).getTime();

    if (shouldAdvanceTimestamp) {
      await supabase
        .from("conversations")
        .update({
          last_message_at: effectiveSentAt,
          updated_at: new Date().toISOString(),
        })
        .eq("id", conversationId);
    }
  } else {
    const { data: newConv, error: convErr } = await supabase
      .from("conversations")
      .insert({
        contact_id: contactId,
        telnyx_number: normalizedFrom,
        last_message_at: effectiveSentAt,
        unread_count: 0,
      })
      .select("id")
      .single();

    if (convErr || !newConv) {
      return { ok: false, action: "skipped", reason: convErr?.message || "Failed to create conversation" };
    }
    conversationId = newConv.id;
  }

  // 6. Insert Outbound Message
  const label = params.sentByLabel || "Telnyx GHL Outbound";
  const storedBody = `${cleanText || "[Outbound SMS]"}\n<!--sent_by:${label}-->`;

  const { data: insertedMsg, error: msgErr } = await supabase
    .from("messages")
    .insert({
      conversation_id: conversationId,
      provider_message_id: providerMessageId,
      direction: "outbound",
      from_number: normalizedFrom,
      to_number: normalizedTo,
      body: storedBody,
      status: params.status,
      error_code: params.errorCode ?? null,
      sent_at: effectiveSentAt,
      created_at: effectiveSentAt,
    })
    .select("id")
    .single();

  if (msgErr) {
    return { ok: false, action: "skipped", reason: msgErr.message };
  }

  return {
    ok: true,
    action: "inserted",
    messageId: insertedMsg?.id,
    conversationId,
  };
}

/**
 * Pulls outbound SMS records across Telnyx MDR pages and inserts any missing ones into Inbox.
 */
export async function syncRecentTelnyxOutboundMessages(maxRecords = 250): Promise<{
  ok: boolean;
  checkedCount: number;
  syncedCount: number;
  skippedCount: number;
  error?: string;
}> {
  const apiKey = (process.env.TELNYX_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!apiKey) {
    return { ok: false, checkedCount: 0, syncedCount: 0, skippedCount: 0, error: "TELNYX_API_KEY missing" };
  }

  try {
    const pageSize = 50;
    const maxPages = Math.max(1, Math.min(10, Math.ceil(maxRecords / pageSize)));
    const allRecords: any[] = [];

    for (let page = 1; page <= maxPages; page++) {
      const res = await fetch(
        `https://api.telnyx.com/v2/detail_records?filter[record_type]=message_detail_record&page[size]=${pageSize}&page[number]=${page}`,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
          cache: "no-store",
        }
      );

      if (!res.ok) {
        if (page === 1) {
          return {
            ok: false,
            checkedCount: 0,
            syncedCount: 0,
            skippedCount: 0,
            error: `Telnyx MDR API returned ${res.status}`,
          };
        }
        break;
      }

      const json = await res.json();
      const pageData: any[] = Array.isArray(json?.data) ? json.data : [];
      allRecords.push(...pageData);

      const totalPages = json?.meta?.total_pages || 1;
      if (page >= totalPages || pageData.length === 0) {
        break;
      }
    }

    const outboundRecords = allRecords.filter((r) => r.direction === "outbound" && r.id);

    if (outboundRecords.length === 0) {
      return { ok: true, checkedCount: 0, syncedCount: 0, skippedCount: 0 };
    }

    const ids = outboundRecords.map((r) => String(r.id));
    const existingSet = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const idChunk = ids.slice(i, i + 100);
      const { data: existingRows } = await supabase
        .from("messages")
        .select("provider_message_id")
        .in("provider_message_id", idChunk);
      for (const row of existingRows || []) {
        if (row.provider_message_id) existingSet.add(row.provider_message_id);
      }
    }

    const missing = outboundRecords.filter((r) => !existingSet.has(String(r.id)));

    let syncedCount = 0;
    let skippedCount = 0;

    // Process missing records in parallel batches of 10 for speed within serverless limits
    for (let i = 0; i < missing.length; i += 10) {
      const batch = missing.slice(i, i + 10);
      const results = await Promise.all(
        batch.map((rec) =>
          upsertTelnyxOutboundToInbox({
            providerMessageId: String(rec.id),
            fromNumber: rec.cli || "",
            toNumber: rec.cld || "",
            status: mapTelnyxOutboundStatus(null, rec.status),
            sentAt: rec.sent_at || rec.completed_at || rec.created_at || null,
            sentByLabel: "Telnyx GHL Outbound",
          })
        )
      );

      for (const result of results) {
        if (result.ok && result.action === "inserted") {
          syncedCount++;
        } else {
          skippedCount++;
        }
      }
    }

    return {
      ok: true,
      checkedCount: outboundRecords.length,
      syncedCount,
      skippedCount,
    };
  } catch (err: any) {
    return {
      ok: false,
      checkedCount: 0,
      syncedCount: 0,
      skippedCount: 0,
      error: err.message || "Failed to sync Telnyx outbound SMS",
    };
  }
}
