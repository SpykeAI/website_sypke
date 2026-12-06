import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { syncRecentTelnyxOutboundMessages } from "@/lib/telnyxInboxSync";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(req: Request) {
  try {
    const cookieStore = await cookies();
    const sessionCookie = cookieStore.get("admin_session")?.value;
    const isDev = process.env.NODE_ENV === "development";

    if (!isDev && sessionCookie !== "authenticated") {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    let limit = 250;
    try {
      const body = await req.json();
      if (body?.limit && typeof body.limit === "number") {
        limit = Math.min(Math.max(body.limit, 1), 500);
      }
    } catch {
      // Optional JSON body
    }

    const result = await syncRecentTelnyxOutboundMessages(limit);
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  } catch (err: any) {
    return NextResponse.json({ ok: false, error: err?.message || "Sync failed" }, { status: 500 });
  }
}
