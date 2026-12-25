"use client";

import { LockKeyhole } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useState } from "react";
import { apiRequest, errorText, useResource } from "@/components/data";
import type { AuthStatus } from "@/components/shell";
import { Feedback } from "@/components/ui";

export default function UnlockPage() {
  const auth = useResource<AuthStatus>("auth");
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get("password");
    setWorking(true);
    setError(undefined);
    try {
      await apiRequest("auth", "POST", { action: "login", password });
      window.location.replace("/");
    } catch (error) {
      setError(errorText(error));
      setWorking(false);
    }
  }

  return <main className="unlock-screen">
    <section className="panel unlock-panel" aria-labelledby="unlock-title">
      <div className="security-setting">
        <span className="brand-icon"><LockKeyhole size={20} /></span>
        <div><h1 id="unlock-title">Personal Finances</h1>
          <p>{auth.data?.authenticated ? "Your workspace is unlocked." : "Enter your password to unlock your workspace."}</p></div>
      </div>
      <Feedback error={error ?? auth.error} />
      {auth.data?.authenticated ? <Link className="button primary" href="/" prefetch={false}>Open Workspace</Link> :
        <form method="post" className="security-form stack" onSubmit={unlock}>
          <div className="form-grid">
            <label><span>Password</span><input type="password" name="password" autoComplete="current-password" maxLength={1024} required /></label>
          </div>
          <button className="button primary" disabled={working}>{working ? "Unlocking…" : "Unlock"}</button>
        </form>}
    </section>
  </main>;
}
