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

/**
 * Finds the contact in GoHighLevel by phone and attaches the tag (positive_reply or negative_reply)
 */
export async function tagGhlContact(params: {
  phone: string;
  tag: "positive_reply" | "negative_reply";
}): Promise<{ success: boolean; contactId?: string; error?: string }> {
  const ghlApiKey =
    process.env.GHL_API_KEY ||
    process.env.LEADCONNECTOR_API_KEY ||
    "pit-us-716ab547-b921-4510-b19d-0eed7962ff74";
  const locationId = process.env.GHL_LOCATION_ID || "6ZCDV1ayTRbyBRUt5BmW";

  if (!ghlApiKey) {
    console.warn("GHL_API_KEY is not configured in environment. Skipping GHL contact tag.");
    return { success: false, error: "GHL_API_KEY not configured" };
  }

  try {
    // 1. First, look up all contacts matching this phone number (handles duplicate contacts in GHL)
    const lookupRes = await fetch(
      `https://services.leadconnectorhq.com/contacts/lookup?locationId=${locationId}&phone=${encodeURIComponent(params.phone)}`,
      {
        headers: {
          Authorization: `Bearer ${ghlApiKey}`,
          Version: "v3",
          Accept: "application/json",
        },
      }
    );

    const lookupData = await lookupRes.json();
    const contacts: any[] = lookupData?.contacts || [];

    const oppositeTag = params.tag === "positive_reply" ? "negative_reply" : "positive_reply";

    if (contacts.length > 0) {
      // Update every duplicate contact record found using dedicated Tags endpoints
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

    // 2. Fallback: Upsert Contact if not found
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
        phone: params.phone,
        tags: [params.tag],
      }),
    });

    const data = await upsertRes.json();

    if (!upsertRes.ok) {
      console.error("GHL Upsert Tag Error:", data);
      return { success: false, error: data.message || "Failed to tag GHL contact" };
    }

    console.log(`[GHL Auto-Tag] Upserted tag "${params.tag}" for contact ${params.phone}`);
    return { success: true, contactId: data?.contact?.id };
  } catch (err: any) {
    console.error("GHL Auto-Tagging exception:", err);
    return { success: false, error: err.message };
  }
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
