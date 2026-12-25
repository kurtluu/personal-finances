export const notificationChannels = ["slack", "email", "push"] as const;
export type NotificationChannel = typeof notificationChannels[number];
type Notification = { title: string; body: string };

function httpsUrl(value: string | undefined) {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function channelConfig(env: NodeJS.ProcessEnv) {
  return {
    slack: httpsUrl(env.ALERTS_SLACK_WEBHOOK_URL),
    email: Boolean(env.ALERTS_RESEND_API_KEY?.trim() && env.ALERTS_EMAIL_TO?.trim() && env.ALERTS_EMAIL_FROM?.trim()),
    push: httpsUrl(env.ALERTS_NTFY_URL),
  };
}

export function configuredChannels(env = process.env) {
  const { slack, email, push } = channelConfig(env);
  return { slack: Boolean(slack), email, push: Boolean(push) };
}

export async function sendNotification(
  channel: NotificationChannel, { title, body }: Notification, fetchImpl = fetch, env = process.env,
) {
  const config = channelConfig(env);
  const target = config[channel];
  if (!target) return "Not configured";
  const options: RequestInit = { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000) };
  const text = `${title}\n${body}`;
  const url = typeof target === "boolean" ? "https://api.resend.com/emails" : target.href;
  switch (channel) {
    case "slack":
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify({ text: text.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!), mrkdwn: false });
      break;
    case "email":
      options.headers = { "Content-Type": "application/json", Authorization: `Bearer ${env.ALERTS_RESEND_API_KEY!.trim()}` };
      options.body = JSON.stringify({ to: [env.ALERTS_EMAIL_TO!.trim()], from: env.ALERTS_EMAIL_FROM!.trim(), subject: title, text: body });
      break;
    case "push":
      options.headers = { "Content-Type": "text/plain; charset=utf-8",
        ...(env.ALERTS_NTFY_TOKEN?.trim() ? { Authorization: `Bearer ${env.ALERTS_NTFY_TOKEN.trim()}` } : {}) };
      options.body = text;
      break;
  }
  try {
    const result = await fetchImpl(url, options);
    return result.ok ? null : `HTTP ${result.status}`;
  } catch {
    return "Delivery request failed";
  }
}
