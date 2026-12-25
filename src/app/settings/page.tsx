"use client";

import { LockKeyhole, ShieldCheck } from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiRequest, errorText } from "@/components/data";
import { type AuthStatus, useFinance } from "@/components/shell";
import { Feedback, PageHeading, Panel } from "@/components/ui";

type Action = "enable" | "change_password" | "disable" | "logout";

function NewPasswordFields() {
  return <>
    <label><span>New password</span><input type="password" name="password" autoComplete="new-password" minLength={8} maxLength={1024} required /></label>
    <label><span>Confirm new password</span><input type="password" name="confirmation" autoComplete="new-password" minLength={8} maxLength={1024} required /></label>
  </>;
}

export default function SettingsPage() {
  const { auth, authError, refreshAuth } = useFinance();
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState<AuthStatus>();
  const [feedback, setFeedback] = useState<{ error?: string; message?: string }>({});
  const enabled = (status ?? auth)?.enabled;

  async function change(action: Action, fields?: Record<string, unknown>, form?: HTMLFormElement) {
    setWorking(true);
    setFeedback({});
    try {
      const next = await apiRequest<AuthStatus>("auth", "POST", { action, ...fields });
      if (action === "logout") {
        window.location.replace("/unlock");
        return;
      }
      form?.reset();
      setStatus(next);
      refreshAuth();
      setFeedback({ message: action === "enable" ? "Password lock enabled." :
        action === "disable" ? "Password lock disabled." : "Password changed. Previous sessions are no longer valid." });
    } catch (error) {
      setFeedback({ error: errorText(error) });
    } finally {
      setWorking(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, action: Exclude<Action, "logout">) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = fields.get("password");
    if (action !== "disable" && password !== fields.get("confirmation")) {
      setFeedback({ error: "The passwords do not match." });
      return;
    }
    void change(action, action === "enable" ? { password } : {
      currentPassword: fields.get("currentPassword"),
      ...(action === "change_password" ? { newPassword: password } : {}),
    }, form);
  }

  return <>
    <PageHeading eyebrow="WORKSPACE" title="Settings" description="Manage security for this workspace." />
    <Panel title="Security" className="security-panel">
      <div className="security-setting">
        <span className="brand-icon"><ShieldCheck size={20} /></span>
        <div><h3>Plaid encryption at rest</h3><p>Plaid secrets and access tokens saved in SQLite are protected with AES-256-GCM. This does not encrypt your financial data.</p></div>
        <span className="status-pill"><span className="dot" />Active</span>
      </div>
      <div className="security-setting">
        <span className="brand-icon"><LockKeyhole size={19} /></span>
        <div><h3>Password Lock</h3><p>Require a password to open this workspace. Use HTTPS when accessing it remotely.</p></div>
        <span className="status-pill">{enabled === undefined ? "Unknown" : enabled ? "Enabled" : "Disabled"}</span>
      </div>
      <Feedback error={feedback.error ?? authError} />
      {feedback.message && <p className="notice success" role="status">{feedback.message}</p>}
      {enabled === false && <form method="post" className="security-form stack" onSubmit={event => submit(event, "enable")}>
        <p>Choose a password with at least 8 characters.</p>
        <div className="form-grid"><NewPasswordFields /></div>
        <button className="button primary" disabled={working}>Enable Password Lock</button>
      </form>}
      {enabled && <div className="stack">
        <button className="button" disabled={working} onClick={() => void change("logout")}><LockKeyhole size={15} />Lock Now</button>
        <form method="post" className="security-form stack" onSubmit={event => submit(event, "change_password")}>
          <h3>Change password</h3>
          <div className="form-grid">
            <label><span>Current password</span><input type="password" name="currentPassword" autoComplete="current-password" maxLength={1024} required /></label>
          </div>
          <div className="form-grid"><NewPasswordFields /></div>
          <button className="button" disabled={working}>Change Password</button>
        </form>
        <form method="post" className="security-form stack" onSubmit={event => submit(event, "disable")}>
          <h3>Disable password lock</h3>
          <div className="form-grid">
            <label><span>Current password</span><input type="password" name="currentPassword" autoComplete="current-password" maxLength={1024} required /></label>
          </div>
          <button className="button danger" disabled={working}>Disable Password Lock</button>
        </form>
      </div>}
    </Panel>
  </>;
}
