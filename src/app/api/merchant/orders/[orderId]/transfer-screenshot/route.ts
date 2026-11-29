import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { order, orderPaymentClaim } from "@/db/schema";
import { getMerchantAccess } from "@/lib/auth/merchant-session";
import { readReadyManagedConnection } from "@/lib/telegram/manager-provisioning";
import { decryptConnectionSecret } from "@/lib/telegram/connection-secrets";

const maxBytes = 5 * 1024 * 1024;

export async function GET(
  _: Request,
  { params }: { params: Promise<{ orderId: string }> },
) {
  const access = await getMerchantAccess();
  const { orderId } = await params;
  const unavailable = () => new Response(null, { status: 404 });
  if (!access || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(orderId)) {
    return unavailable();
  }
  const db = getDb();
  const [evidence] = await db.select({
    connectionId: order.connectionId,
    fileId: orderPaymentClaim.screenshotFileId,
  }).from(orderPaymentClaim)
    .innerJoin(order, eq(order.id, orderPaymentClaim.orderId))
    .where(and(
      eq(order.id, orderId),
      eq(order.storeId, access.scope.storeId),
      eq(orderPaymentClaim.storeId, access.scope.storeId),
    )).limit(1);
  if (!evidence?.fileId || !evidence.connectionId) return unavailable();

  const connection = await readReadyManagedConnection(db, evidence.connectionId);
  if (!connection || connection.storeId !== access.scope.storeId) return unavailable();

  try {
    const token = decryptConnectionSecret(connection.tokenCiphertext, connection.tokenKeyId);
    const signal = AbortSignal.timeout(7000);
    const lookup = await fetch(`https://api.telegram.org/bot${token}/getFile`, {
      cache: "no-store", redirect: "error", signal, method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_id: evidence.fileId }),
    });
    if (!lookup.ok) return unavailable();

    const { ok, result } = await lookup.json() as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
    };
    const path = result?.file_path;
    if (!ok || !path || !/^photos\/[A-Za-z0-9_-]+\.jpg$/.test(path) ||
      !result.file_size || result.file_size > maxBytes) return unavailable();

    const image = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, {
      cache: "no-store", redirect: "error", signal,
    });
    if (!image.ok || !image.body) return unavailable();
    return new Response(image.body, { headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return unavailable();
  }
}
