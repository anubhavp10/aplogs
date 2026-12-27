const credential = /^auth$|authorization|cookie|password|passwd|passphrase|secret|token|apikey|privatekey|signature|credential/i;
const hidden = "[redacted]";

export function maskCredentials(text: string) {
  return text
    .replace(/ap[ks]_[\w-]{43}/g, hidden)
    .replace(/\b(?:Bearer|Basic)\s+[\w./+=~-]+/gi, hidden)
    .replace(/((?:authorization|cookie|private[_-]?key|password|passwd|passphrase|secret|token|signature|credential|api[_-]?key)["']?\s*[:=]\s*)("[^"]*"?|[^\s,}]+)/gi,
      (_, prefix, value) => prefix + (value.startsWith('"') ? JSON.stringify(hidden) : hidden));
}

export function maskIdentifiers(row: { eventId: string; orderId: string | null }) {
  row.eventId = maskCredentials(row.eventId);
  if (row.orderId) row.orderId = maskCredentials(row.orderId);
}

// Ingress already validated the JSON. Only decode individual strings so duplicate keys and large integers survive.
const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^"\s{}[\],:]+/g;

export function maskPayload(raw: string) {
  let sensitive = false;
  let skipping = 0;
  return raw.replace(tokens, (token, offset) => {
    const opens = token === "{" || token === "[";
    if (skipping) {
      if (opens) skipping++;
      if (token === "}" || token === "]") skipping--;
      return "";
    }
    if (sensitive && token !== ":") {
      sensitive = false;
      if (opens) skipping = 1;
      return JSON.stringify(hidden);
    }
    if (!token.startsWith('"')) return token;
    const value: string = JSON.parse(token);
    if (/^\s*:/.test(raw.slice(offset + token.length))) {
      sensitive = credential.test(value.replace(/[^a-z]/gi, ""));
    }
    const safe = maskCredentials(value);
    return safe === value ? token : JSON.stringify(safe);
  });
}

export function maskPreview(text: string) {
  // A bounded response can end halfway through a key or a string.
  if (/^\s*[{[]/.test(text)) {
    try {
      JSON.parse(text);
      return maskPayload(text);
    } catch {
      if (credential.test(text.replace(/[^a-z]/gi, ""))) return hidden;
    }
  }
  return maskCredentials(text);
}

export function formatPayload(raw: string) {
  const parts: string[] = [];
  let depth = 0;
  let previous = "";
  let size = 0;
  for (const [token] of raw.matchAll(tokens)) {
    const closes = token === "}" || token === "]";
    if (closes) depth--;
    if (depth > 48) return null;
    const opened = previous === "{" || previous === "[";
    if ((opened && !closes) || previous === "," || (closes && !opened)) {
      size += 1 + depth * 2;
      parts.push("\n", "  ".repeat(depth));
    }
    size += token === ":" ? 2 : token.length;
    // Indentation can turn a small array into megabytes of whitespace.
    if (size > 512 * 1024) return null;
    parts.push(token === ":" ? ": " : token);
    if (token === "{" || token === "[") depth++;
    previous = token;
  }
  return parts.join("");
}
