import { alertSource, evaluateAlerts, getAlerts, updateAlertSettings } from "@/lib/alerts";
import { api, ApiError, bodyOf } from "@/lib/api";
import { getDb, isDemo } from "@/lib/db";
import { configuredChannels, notificationChannels, sendNotification } from "@/lib/notifications";

export function GET() {
  return api(() => getAlerts(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    const db = getDb();
    if (body.action === "evaluate") return evaluateAlerts(db);
    if (body.action !== "test") throw new ApiError("Unknown alert action.");
    const channel = body.channel ?? "all";
    if (channel !== "all" && !notificationChannels.some(option => option === channel)) throw new ApiError("Unknown alert channel.");
    if (isDemo(db)) throw new ApiError("Test notifications are unavailable in demo mode.", 409);
    const configured = configuredChannels();
    const selected = notificationChannels.filter(option => configured[option] && (channel === "all" || channel === option));
    if (!selected.length) throw new ApiError("No selected notification channels are configured.", 409);
    const results = await Promise.all(selected.map(async option => ({
      channel: option,
      error: await sendNotification(option, { title: "Personal Finances test alert", body: "Your notification channel is connected." }),
    })));
    return { results };
  });
}

export function PATCH(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    const db = getDb();
    return { settings: updateAlertSettings(db, alertSource(db), body) };
  });
}
