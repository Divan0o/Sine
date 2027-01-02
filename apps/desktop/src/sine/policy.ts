export const scheme = "sine-sample";
const origin = scheme + "://app/";
export const entry = origin + "index.html";

const assets = new Map([
  [entry, { name: "index.html", type: "mainFrame", mime: "text/html" }],
  [origin + "app.js", { name: "app.js", type: "script", mime: "text/javascript" }],
  [origin + "app.css", { name: "app.css", type: "stylesheet", mime: "text/css" }],
]);

export function assetFor(url: string, method: string) {
  return method === "GET" ? assets.get(url) : undefined;
}

export function permit(url: string, method: string, resourceType: string) {
  const asset = assetFor(url, method);
  return asset !== undefined && asset.type === resourceType;
}

export const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "worker-src 'none'",
].join("; ");

export function scenario(name: string | undefined) {
  switch (name) {
    case "empty":
    case "page":
    case "small":
    case "large":
    case "dense":
    case "check":
      return name;
    default:
      return undefined;
  }
}
