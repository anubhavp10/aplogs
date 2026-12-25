export default function Home() {
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", margin: "10vh 8vw" }}>
      <h1>Aplogs</h1>
      <p>Webhook delivery and recovery</p>
      <a href="/api/health">Check web service status</a>
      <p><a href="/api/ready">Check PostgreSQL and worker status</a></p>
    </main>
  );
}
