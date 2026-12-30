// Talks to the daemon on the loopback address. `config.json` is written by the daemon for each YouTube start and
// holds a token that is only good for these two routes; web pages cannot read it.
const CALLS = ["heartbeat", "exit"];

const config = fetch(chrome.runtime.getURL("config.json")).then((response) => response.json());

async function call({ type, seq }) {
  const { base, token } = await config;
  const response = await fetch(`${base}/api/v1/youtube-bridge/${type}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-QP-Bridge-Token": token },
    body: JSON.stringify(type === "heartbeat" ? { seq } : {}),
  });
  return response.ok ? response.json() : { ok: false };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !CALLS.includes(message?.type)) return false;
  call(message).then(sendResponse, () => sendResponse({ ok: false }));
  return true;
});
