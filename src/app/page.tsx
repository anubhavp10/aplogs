import { cookies } from "next/headers";
import { cookieName } from "../auth.ts";
import { DemoSession } from "./demo-session.tsx";
import "./inbox.css";
import "./event-detail.css";
import "./bulk-recovery.css";
import "./reports.css";
import "./glacier.css";

export default async function Home() {
  const hasCookie = (await cookies()).has(cookieName);
  return (
    <main className="workspace">
      <DemoSession hasCookie={hasCookie} />
    </main>
  );
}
