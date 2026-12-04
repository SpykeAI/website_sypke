/**
 * GoHighLevel (GHL) & AI Intent Classification Helper
 * Automatically analyzes inbound customer replies from Telnyx and tags the contact in GHL
 * so that GHL workflows route automatically (Positive Reply vs Negative Reply).
 */

export type ReplyIntent = "positive" | "negative" | "neutral";

/**
 * Fast keyword-based intent detection + optional OpenAI fallback
 */
export async function classifyReplyIntent(text: string): Promise<ReplyIntent> {
  const clean = text.trim().toLowerCase();

  // 1. High-confidence Negative / Opt-Out keywords
  const negativeRegex = /\b(stop|unsubscribe|cancel|quit|end|remove|not interested|dont call|don't call|do not call|do not disturb|don't disturb|dont disturb|dnd|do not text|don't text|dont text|leave me alone|wrong number|never|no|nope)\b/i;
  if (negativeRegex.test(clean)) {
    return "negative";
  }

  // 2. High-confidence Positive keywords
  const positiveRegex = /\b(yes|yeah|yep|sure|interested|tell me more|call me|sounds good|ready|ok|okay|available|when|what time|lets do it|let's do it|please call)\b/i;
  if (positiveRegex.test(clean)) {
    return "positive";
  }

  // 3. Fallback to OpenAI GPT-4o-mini if API key is configured
  if (process.env.OPENAI_API_KEY) {
    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0,
          messages: [
            {
              role: "system",
              content:
                "You are an expert cold outreach SMS classifier for real estate and home services. Classify the customer's response into exactly one intent: 'positive' (interested, asking questions, agreeing to call), 'negative' (not interested, refusal, stop), or 'neutral' (unclear, random). Return ONLY a JSON object: {\"intent\": \"positive\" | \"negative\" | \"neutral\"}",
            },
            {
              role: "user",
              content: text,
            },
          ],
          response_format: { type: "json_object" },
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const parsed = JSON.parse(data.choices?.[0]?.message?.content || "{}");
        if (parsed.intent === "positive" || parsed.intent === "negative") {
          return parsed.intent;
        }
      }
    } catch (err) {
      console.error("OpenAI Intent Classification error:", err);
    }
  }

  return "neutral";
}

function getGhlConfig() {
  const ghlApiKey = (
    process.env.GHL_API_KEY ||
    process.env.LEADCONNECTOR_API_KEY ||
    "pit-us-716ab547-b921-4510-b19d-0eed7962ff74"
  )
    .trim()
    .replace(/^["']|["']$/g, "");
  const locationId = (process.env.GHL_LOCATION_ID || "6ZCDV1ayTRbyBRUt5BmW")
    .trim()
    .replace(/^["']|["']$/g, "");
  const conversationProviderId = (process.env.GHL_CONVERSATION_PROVIDER_ID || "")
    .trim()
    .replace(/^["']|["']$/g, "");

  return { ghlApiKey, locationId, conversationProviderId };
}

async function lookupGhlContactsByPhone(phone: string): Promise<any[]> {
  const { ghlApiKey, locationId } = getGhlConfig();
  if (!ghlApiKey) return [];

  const lookupRes = await fetch(
    `https://services.leadconnectorhq.com/contacts/lookup?locationId=${locationId}&phone=${encodeURIComponent(phone)}`,
    {
      headers: {
        Authorization: `Bearer ${ghlApiKey}`,
        Version: "v3",
        Accept: "application/json",
      },
    }
  );

  if (!lookupRes.ok) return [];
  const lookupData = await lookupRes.json();
  return Array.isArray(lookupData?.contacts) ? lookupData.contacts : [];
}

async function upsertGhlContactByPhone(
  phone: string,
  tags?: string[]
): Promise<{ success: boolean; contactId?: string; error?: string }> {
  const { ghlApiKey, locationId } = getGhlConfig();
  if (!ghlApiKey) {
    return { success: false, error: "GHL_API_KEY not configured" };
  }

  const upsertRes = await fetch("https://services.leadconnectorhq.com/contacts/upsert", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ghlApiKey}`,
      Version: "2021-07-28",
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      locationId,
      phone,
      ...(tags && tags.length > 0 ? { tags } : {}),
    }),
  });

  const data = await upsertRes.json();
  if (!upsertRes.ok) {
    return { success: false, error: data?.message || `GHL upsert failed (${upsertRes.status})` };
  }

  return { success: true, contactId: data?.contact?.id };
}

/**
 * Finds the contact in GoHighLevel by phone and attaches the tag (positive_reply or negative_reply)
 */
export async function tagGhlContact(params: {
  phone: string;
  tag: "positive_reply" | "negative_reply";
}): Promise<{ success: boolean; contactId?: string; error?: string }> {
  const { ghlApiKey } = getGhlConfig();

  if (!ghlApiKey) {
    console.warn("GHL_API_KEY is not configured in environment. Skipping GHL contact tag.");
    return { success: false, error: "GHL_API_KEY not configured" };
  }

  try {
    const contacts = await lookupGhlContactsByPhone(params.phone);
    const oppositeTag = params.tag === "positive_reply" ? "negative_reply" : "positive_reply";

    if (contacts.length > 0) {
      for (const c of contacts) {
        const currentTags: string[] = Array.isArray(c.tags) ? c.tags : [];

        if (currentTags.includes(oppositeTag)) {
          await fetch(`https://services.leadconnectorhq.com/contacts/${c.id}/tags`, {
            method: "DELETE",
            headers: {
              Authorization: `Bearer ${ghlApiKey}`,
              Version: "2021-07-28",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tags: [oppositeTag] }),
          });
        }

        await fetch(`https://services.leadconnectorhq.com/contacts/${c.id}/tags`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ghlApiKey}`,
            Version: "2021-07-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tags: [params.tag] }),
        });
      }

      console.log(`[GHL Auto-Tag] Added tag "${params.tag}" to ${contacts.length} contact(s) for ${params.phone}`);
      return { success: true, contactId: contacts[0]?.id };
    }

    const upserted = await upsertGhlContactByPhone(params.phone, [params.tag]);
    if (!upserted.success) {
      console.error("GHL Upsert Tag Error:", upserted.error);
      return upserted;
    }

    console.log(`[GHL Auto-Tag] Upserted tag "${params.tag}" for contact ${params.phone}`);
    return upserted;
  } catch (err: any) {
    console.error("GHL Auto-Tagging exception:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Shared helper to log a Telnyx SMS (inbound or outbound) into the contact's GoHighLevel Conversation thread.
 * Uses POST /conversations/messages/inbound (Version: v3) which sets direction without re-dispatching via GHL LC Phone.
 */
async function syncSmsToGhlConversation(params: {
  phone: string;
  fromNumber?: string;
  toNumber?: string;
  messageText: string;
  direction: "inbound" | "outbound";
  date?: string;
  attachments?: string[];
}): Promise<{
  success: boolean;
  contactId?: string;
  conversationId?: string;
  messageId?: string;
  statusCode?: number;
  error?: string;
}> {
  const { ghlApiKey, locationId, conversationProviderId } = getGhlConfig();

  if (!ghlApiKey) {
    return { success: false, error: "GHL_API_KEY not configured" };
  }

  try {
    // 1. Resolve or create GHL Contact ID
    const existingContacts = await lookupGhlContactsByPhone(params.phone);
    let contactId: string | undefined = existingContacts[0]?.id;

    if (!contactId) {
      const created = await upsertGhlContactByPhone(params.phone);
      if (!created.success || !created.contactId) {
        return { success: false, error: created.error || "Failed to resolve GHL contact" };
      }
      contactId = created.contactId;
    }

    const eventTimestamp = params.date || new Date().toISOString();

    // 2. Post SMS to GHL Conversations v3 API
    const payload: Record<string, any> = {
      type: "SMS",
      contactId,
      message: params.messageText,
      direction: params.direction,
      date: eventTimestamp,
    };

    if (conversationProviderId) {
      payload.conversationProviderId = conversationProviderId;
    }
    if (params.attachments && params.attachments.length > 0) {
      payload.attachments = params.attachments;
    }

    const ghlRes = await fetch("https://services.leadconnectorhq.com/conversations/messages/inbound", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ghlApiKey}`,
        Version: "v3",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    const ghlData = await ghlRes.json().catch(() => ({}));

    // Optional workflow webhook forwarding for inbound SMS if configured
    if (params.direction === "inbound") {
      const inboundWebhookUrl = (process.env.GHL_INBOUND_SMS_WEBHOOK_URL || "").trim();
      if (inboundWebhookUrl) {
        fetch(inboundWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            locationId,
            contactId,
            fromNumber: params.phone,
            toNumber: params.toNumber || "",
            message: params.messageText,
            receivedAt: eventTimestamp,
          }),
        }).catch((e) => console.error("Optional GHL inbound webhook forward error:", e));
      }
    }

    if (!ghlRes.ok) {
      const errMsg =
        ghlData?.message ||
        ghlData?.error ||
        `GHL Conversations API returned ${ghlRes.status}`;
      console.error(`[GHL ${params.direction} Conversation Error] (${ghlRes.status}):`, ghlData);
      return {
        success: false,
        contactId,
        statusCode: ghlRes.status,
        error: errMsg,
      };
    }

    // For inbound replies, mark conversation unread so it appears in GHL's Unread inbox tab
    if (params.direction === "inbound" && ghlData?.conversationId) {
      try {
        await fetch(`https://services.leadconnectorhq.com/conversations/${ghlData.conversationId}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${ghlApiKey}`,
            Version: "2021-04-15",
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ unreadCount: 1 }),
        });
      } catch (e) {
        console.error("GHL unreadCount update error:", e);
      }
    }

    console.log(
      `[GHL ${params.direction} Conversation] Synced SMS for ${params.phone} -> contactId=${contactId}, conversationId=${ghlData?.conversationId}`
    );

    return {
      success: true,
      contactId,
      conversationId: ghlData?.conversationId,
      messageId: ghlData?.messageId,
      statusCode: ghlRes.status,
    };
  } catch (err: any) {
    console.error(`GHL ${params.direction} Conversation exception:`, err);
    return { success: false, error: err.message };
  }
}

/**
 * Posts a Telnyx Inbound SMS directly into the contact's GoHighLevel Conversation thread.
 */
export async function sendInboundSmsToGhlConversation(params: {
  phone: string;
  toNumber?: string;
  messageText: string;
  receivedAt?: string;
  attachments?: string[];
}) {
  return syncSmsToGhlConversation({
    phone: params.phone,
    toNumber: params.toNumber,
    messageText: params.messageText,
    direction: "inbound",
    date: params.receivedAt,
    attachments: params.attachments,
  });
}

/**
 * Logs an Outbound SMS sent from SpykeAI Admin Portal into the contact's GoHighLevel Conversation thread.
 */
export async function sendOutboundSmsToGhlConversation(params: {
  phone: string;
  fromNumber?: string;
  messageText: string;
  sentAt?: string;
}) {
  return syncSmsToGhlConversation({
    phone: params.phone,
    fromNumber: params.fromNumber,
    messageText: params.messageText,
    direction: "outbound",
    date: params.sentAt,
  });
}

/**
 * Master handler invoked by Telnyx Inbound Webhook
 */
export async function handleGhlAutoTagging(params: {
  phone: string;
  messageText: string;
}) {
  const intent = await classifyReplyIntent(params.messageText);
  console.log(`[Telnyx Reply] "${params.messageText}" classified as Intent: ${intent}`);

  if (intent === "positive") {
    await tagGhlContact({ phone: params.phone, tag: "positive_reply" });
  } else if (intent === "negative") {
    await tagGhlContact({ phone: params.phone, tag: "negative_reply" });
  }

  return { intent };
}
