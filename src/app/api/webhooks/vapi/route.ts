import { NextResponse } from "next/server";
import { handleVapiEndOfCallSms, VapiEndOfCallPayload } from "@/lib/vapiPostCallSms";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(req: Request) {
  try {
    // Optional shared secret check if VAPI_WEBHOOK_SECRET is configured
    const expectedSecret = (process.env.VAPI_WEBHOOK_SECRET || "").trim();
    if (expectedSecret) {
      const providedSecret = req.headers.get("x-vapi-secret") || "";
      if (providedSecret !== expectedSecret) {
        return NextResponse.json({ ok: false, error: "Unauthorized webhook secret" }, { status: 401 });
      }
    }

    const body: VapiEndOfCallPayload = await req.json();
    const result = await handleVapiEndOfCallSms(body);

    return NextResponse.json({
      received: true,
      ...result,
    });
  } catch (error: any) {
    console.error("Error in /api/webhooks/vapi:", error);
    return NextResponse.json(
      { received: true, ok: false, error: error?.message || "Invalid payload" },
      { status: 200 }
    );
  }
}
