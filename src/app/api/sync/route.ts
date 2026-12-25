import { api, ApiError, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { disconnectPlaidItem } from "@/lib/plaid";
import { clearPlaidConfig, resetDemo, savePlaidConfig, syncNow, syncStatus } from "@/lib/sync";

export function GET() {
  return api(() => syncStatus(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request, true);
    const db = getDb();
    if (body.action === "toggle_auto_sync") {
      if (typeof body.enabled !== "boolean") throw new ApiError("enabled must be true or false.");
      db.prepare("UPDATE sync_state SET auto_sync_enabled=? WHERE id=1").run(Number(body.enabled));
      return syncStatus(db);
    }
    if (body.action === "reset_demo") return resetDemo(db);
    if (body.action === "save_plaid_config") return savePlaidConfig(db, body);
    if (body.action === "clear_plaid_config") return clearPlaidConfig(db);
    if (body.action === "disconnect_plaid") {
      const result = await disconnectPlaidItem(db, body.itemId);
      return { ...syncStatus(db), ...result };
    }
    if (body.action !== undefined && body.action !== "sync") throw new ApiError("Unknown sync action.");
    return syncNow(db);
  });
}
